/**
 * Runs the session's machine on its own, with no I/O: the statuses that its events reach, the
 * counters of the race guard, the sign-outs in progress, the writes that it requests, and the pure
 * decisions of the runner. `Accounts.test.ts` runs the same machine through the instance, against the harness.
 * @module
 */
import * as Accounts from '../Accounts.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { Address, Bytes, Hash, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { createActor } from 'xstate'
import {
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
} from 'vite-plus/test'
import { getShortestPaths } from 'xstate/graph'
import { create, machines, toChain } from './Session.js'

describe('machines.session', () => {
  /** A saved session whose access key expired, which an authorization renews. */
  const expired = Session.from({
    accessToken: 'expired',
    expiresAt: 1,
    refreshToken: 'expired',
    user: { email: 'tempo-id-test+session@example.org', id: 'user_1' },
  })

  /** The same user's session after the authorization. */
  const renewed = Session.from({
    ...expired,
    accessToken: 'renewed',
    expiresAt: 2,
    refreshToken: 'renewed',
  })

  /** Another user's session. */
  const other = Session.from({
    ...renewed,
    user: { email: 'tempo-id-test+other@example.org', id: 'user_2' },
  })

  describe('machine', () => {
    /** The shortest paths of the machine's graph, which the graph tests share. */
    let shortest: ReturnType<typeof getShortestPaths<typeof machines.session>>
    const paths = () => shortest
    // The traversal takes more than 30 seconds on a CI runner.
    beforeAll(() => {
      shortest = getShortestPaths(machines.session, traversal)
    }, 120_000)

    test('reaches every status along its shortest paths', () => {
      const all = paths()

      const reached = new Set(all.map((path) => path.state.value))

      expect([...reached].sort()).toMatchInlineSnapshot(`
        [
          "pending",
          "reauthorizing",
          "signedIn",
          "signedOut",
        ]
      `)
    })

    test('rests in the status that its context selects, in every state that it reaches', () => {
      // A shortest path ends at each distinct state, so the paths' ends cover every state. A
      // transition that changes a value of `select` without `settling` leaves a stale status here.
      const snapshots = paths().map((path) => path.state)

      const stale = snapshots
        .filter(
          (snapshot) => snapshot.value !== machines.select(snapshot.context),
        )
        .map((snapshot) => [snapshot.value, machines.select(snapshot.context)])

      expect(snapshots.length).toBeGreaterThan(4)
      expect(stale).toEqual([])
    })

    test('shows the session that the instance holds while signedIn, and none while signedOut, in every state that it reaches', () => {
      const snapshots = paths().map((path) => path.state)

      const disagree = snapshots
        .map((snapshot) => ({
          // The instance keeps a session that expired while it held it, but shows none.
          held:
            snapshot.context.session !== undefined &&
            snapshot.context.session !== snapshot.context.expired,
          status: machines.status(snapshot),
        }))
        .filter((entry) => {
          if (entry.status.status === 'signedIn') return !entry.held
          if (entry.status.status === 'signedOut') return entry.held
          return entry.status.status === 'reauthorizing' && entry.held
        })

      expect(disagree).toEqual([])
    })

    test('sends every event type of the machine from the states that it reaches', () => {
      const snapshots = paths().map((path) => path.state)

      const sent = new Set(
        snapshots.flatMap((snapshot) =>
          traversal
            .events(snapshot)
            .filter((event) => snapshot.can(event))
            .map((event) => event.type),
        ),
      )

      expect([...sent].sort()).toEqual(
        [...Object.keys(events), expiry.type].sort(),
      )
    })

    test('holds the context that its state cannot express consistent, in every state that it reaches', () => {
      const snapshots = paths().map((path) => path.state)

      // A logout in progress is a run of a sign-out in progress, and a run never ends below zero.
      const inconsistent = snapshots.filter((snapshot) => {
        const {
          deferred,
          exclusives,
          loaded,
          logouts,
          reads,
          signInHooks,
          signingOut,
        } = snapshot.context
        if (reads < 0 || exclusives < 0 || signInHooks < 0) return true
        if (deferred && (loaded || reads === 0)) return true
        if (logouts.running < 0) return true
        if (logouts.running > logouts.started) return true
        if (signingOut && signingOut.runs < 1) return true
        return logouts.running > (signingOut?.runs ?? 0)
      })

      expect(inconsistent).toEqual([])
    })

    test('defers a subscription load while reads run before load, and resumes only when the last read settles without loading', () => {
      const resumed: number[] = []
      const actor = createActor(
        machines.session.provide({
          actions: {
            resume: () => {
              resumed.push(1)
            },
          },
        }),
      ).start()

      expect(machines.hydrates(actor.getSnapshot())).toBe(true)
      // Two overlapping reads start before load; a subscription defers while they run.
      actor.send({ type: 'read.start' })
      actor.send({ type: 'read.start' })
      expect(machines.hydrates(actor.getSnapshot())).toBe(false)
      actor.send({ type: 'hydrate.defer' })
      expect(actor.getSnapshot().context.deferred).toBe(true)
      // First read settles without loading: second read still holds off resumption.
      actor.send({ type: 'read.end' })
      expect(resumed).toEqual([])
      expect(actor.getSnapshot().context.deferred).toBe(true)
      // Last read settles without loading: `resume` runs once and clears `deferred`.
      actor.send({ type: 'read.end' })
      expect(resumed).toEqual([1])
      expect(actor.getSnapshot().context.deferred).toBe(false)
      expect(machines.hydrates(actor.getSnapshot())).toBe(true)

      // When a read loads the session before settling, `deferred` clears and `resume` does not run.
      actor.send({ type: 'read.start' })
      actor.send({ type: 'hydrate.defer' })
      actor.send({ type: 'load' })
      actor.send({ type: 'read.end' })
      expect(resumed).toEqual([1])
      expect(actor.getSnapshot().context.deferred).toBe(false)
      expect(machines.hydrates(actor.getSnapshot())).toBe(false)
    })

    test('blocks a nested refresh only while both an exclusive lock run and sign-in hooks run', () => {
      const actor = createActor(machines.session).start()
      const blocked = () => machines.refreshBlocked(actor.getSnapshot())

      expect(blocked()).toBe(false)

      // An exclusive run without sign-in hooks does not block.
      actor.send({ type: 'exclusive.start' })
      expect(blocked()).toBe(false)

      // Overlapping sign-in hooks during an exclusive run block a nested refresh.
      actor.send({ type: 'signInHooks.start' })
      expect(blocked()).toBe(true)

      // A second overlapping exclusive run keeps the block until every run settles.
      actor.send({ type: 'exclusive.start' })
      actor.send({ type: 'exclusive.end' })
      expect(blocked()).toBe(true)
      actor.send({ type: 'exclusive.end' })
      expect(blocked()).toBe(false)

      // Sign-in hooks alone do not block.
      actor.send({ type: 'exclusive.start' })
      expect(blocked()).toBe(true)
      actor.send({ type: 'signInHooks.end' })
      expect(blocked()).toBe(false)
      actor.send({ type: 'exclusive.end' })
      expect(blocked()).toBe(false)
    })

    test('reads the store for the kept expired session once while authorizations run, until another one starts, a change, or the last one ends', () => {
      const actor = createActor(machines.session).start()
      const checked = () => machines.checked(actor.getSnapshot().context)
      const seen: boolean[] = []

      actor.send({ renewing: expired, session: undefined, type: 'set' })
      actor.send({ type: 'lapsed.checked' })
      seen.push(checked())
      actor.send({ type: 'authorize.start' })
      actor.send({ type: 'lapsed.checked' })
      seen.push(checked())
      actor.send({ type: 'authorize.start' })
      seen.push(checked())
      actor.send({ type: 'lapsed.checked' })
      actor.send({ type: 'authorize.end' })
      seen.push(checked())
      actor.send({
        renewing: expired,
        session: undefined,
        signIn: false,
        type: 'adopt',
      })
      seen.push(checked())
      actor.send({ type: 'lapsed.checked' })
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'authorize.start' })
      seen.push(checked())

      expect(seen).toEqual([false, true, false, true, false, false])
    })

    test('keeps the read of the kept expired session only for the first authorization that starts in the callback of the only authorization in progress', () => {
      const actor = createActor(machines.session).start()
      const checked = () => machines.checked(actor.getSnapshot().context)
      const seen: boolean[] = []

      actor.send({ renewing: expired, session: undefined, type: 'set' })
      actor.send({ type: 'authorize.start' })
      actor.send({ type: 'lapsed.checked' })
      actor.send({ type: 'delegate.start' })
      actor.send({ type: 'authorize.start' })
      seen.push(checked())
      actor.send({ type: 'authorize.start' })
      seen.push(checked())
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'lapsed.checked' })
      actor.send({ type: 'authorize.start' })
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'authorize.start' })
      seen.push(checked())
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'delegate.end' })
      actor.send({ type: 'authorize.start' })
      seen.push(checked())

      expect(seen).toEqual([true, false, false, false])
    })

    test("marks the session that another context saved as adopted, through its refresh, until the instance's own sign-in or sign-out", () => {
      const actor = createActor(machines.session).start()
      const seen: boolean[] = []

      seen.push(machines.adopted(actor.getSnapshot()))
      actor.send({ session: renewed, signIn: false, type: 'adopt' })
      seen.push(machines.adopted(actor.getSnapshot()))
      actor.send({
        session: { ...renewed, accessToken: 'refreshed' },
        type: 'set',
      })
      seen.push(machines.adopted(actor.getSnapshot()))
      actor.send({ session: other, signIn: true, type: 'set' })
      seen.push(machines.adopted(actor.getSnapshot()))
      actor.send({ session: renewed, signIn: false, type: 'adopt' })
      actor.send({ session: undefined, type: 'set' })
      seen.push(machines.adopted(actor.getSnapshot()))

      expect(seen).toEqual([false, true, true, false, false])
    })

    test("moves the kept expired session's access keys to the chain that a switch selects", () => {
      const actor = createActor(machines.session).start()
      const accessKey = {
        account: '0x1',
        chainId: 4217,
        keyAuthorization: { keyId: '0xa' },
      } as never

      actor.send({
        renewing: { ...expired, accessKey },
        session: undefined,
        type: 'set',
      })
      actor.send({ chainId: 42431, type: 'renewing.move' })
      const moved = actor.getSnapshot().context.renewing
      actor.send({ chainId: 4217, type: 'renewing.move' })
      const back = actor.getSnapshot().context.renewing

      expect({
        accessKeys: moved?.accessKeys,
        back: back?.accessKey,
        moved: moved?.accessKey,
      }).toEqual({
        accessKeys: [accessKey],
        back: accessKey,
        moved: undefined,
      })
    })

    test('moves a kept expired session that the instance adopts after a switch, until a change sets a session', () => {
      const actor = createActor(machines.session).start()
      const accessKey = {
        account: '0x1',
        chainId: 4217,
        keyAuthorization: { keyId: '0xa' },
      } as never

      actor.send({ chainId: 42431, type: 'renewing.move' })
      // A read that started before the switch adopts the earlier chain's copy, which moves too.
      actor.send({
        renewing: { ...expired, accessKey },
        session: undefined,
        signIn: false,
        type: 'adopt',
      })
      const adopted = actor.getSnapshot().context.renewing?.accessKey
      actor.send({ session: renewed, type: 'set' })
      actor.send({
        renewing: { ...expired, accessKey },
        session: undefined,
        type: 'set',
      })
      const kept = actor.getSnapshot().context.renewing?.accessKey

      expect({ adopted, kept }).toEqual({ adopted: undefined, kept: accessKey })
    })

    test('holds reauthorizing while an authorization renews an expired session, then signedIn with the new session', () => {
      const actor = createActor(machines.session).start()

      actor.send({ type: 'authorize.start' })
      actor.send({ renewing: expired, session: undefined, type: 'set' })
      const renewing = machines.status(actor.getSnapshot())
      actor.send({ session: renewed, type: 'set' })
      actor.send({ type: 'authorize.end' })
      const signedIn = machines.status(actor.getSnapshot())

      expect(renewing).toEqual({ session: expired, status: 'reauthorizing' })
      expect(signedIn).toEqual({ session: renewed, status: 'signedIn' })
      expect(actor.getSnapshot().context.renewing).toBeUndefined()
    })

    test('holds reauthorizing with the held session whose access key expired, from the start of the authorization that renews it', () => {
      const actor = createActor(machines.session).start()
      const seen: unknown[] = []

      actor.send({ type: 'load' })
      actor.send({ session: expired, type: 'set' })
      actor.send(expiry)
      seen.push(machines.status(actor.getSnapshot()))
      actor.send({ type: 'authorize.start' })
      seen.push(machines.status(actor.getSnapshot()))
      actor.send({ renewing: expired, session: undefined, type: 'set' })
      seen.push(machines.status(actor.getSnapshot()))
      actor.send({ session: renewed, type: 'set' })
      actor.send({ type: 'authorize.end' })
      seen.push(machines.status(actor.getSnapshot()))

      expect(seen.map((entry) => JSON.stringify(entry))).toMatchInlineSnapshot(`
        [
          "{"status":"signedOut"}",
          "{"session":{"accessToken":"expired","expiresAt":1,"refreshToken":"expired","user":{"email":"tempo-id-test+session@example.org","id":"user_1"}},"status":"reauthorizing"}",
          "{"session":{"accessToken":"expired","expiresAt":1,"refreshToken":"expired","user":{"email":"tempo-id-test+session@example.org","id":"user_1"}},"status":"reauthorizing"}",
          "{"session":{"accessToken":"renewed","expiresAt":2,"refreshToken":"renewed","user":{"email":"tempo-id-test+session@example.org","id":"user_1"}},"status":"signedIn"}",
        ]
      `)
    })

    test('keeps the expired session that load emptied outside an authorization, so the next authorization renews it, until a sign-out', () => {
      const actor = createActor(machines.session).start()
      const seen: unknown[] = []

      actor.send({ type: 'load' })
      actor.send({ renewing: expired, session: undefined, type: 'set' })
      seen.push(machines.status(actor.getSnapshot()))
      actor.send({ type: 'authorize.start' })
      seen.push(machines.status(actor.getSnapshot()))
      actor.send({ session: undefined, type: 'set' })
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'authorize.start' })
      seen.push(machines.status(actor.getSnapshot()))
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'signOut' })
      actor.send({ type: 'authorize.start' })
      seen.push(machines.status(actor.getSnapshot()))

      expect(seen.map((entry) => JSON.stringify(entry))).toMatchInlineSnapshot(`
        [
          "{"status":"signedOut"}",
          "{"session":{"accessToken":"expired","expiresAt":1,"refreshToken":"expired","user":{"email":"tempo-id-test+session@example.org","id":"user_1"}},"status":"reauthorizing"}",
          "{"session":{"accessToken":"expired","expiresAt":1,"refreshToken":"expired","user":{"email":"tempo-id-test+session@example.org","id":"user_1"}},"status":"reauthorizing"}",
          "{"status":"pending"}",
        ]
      `)
      expect(actor.getSnapshot().context.renewing).toBeUndefined()
    })

    test('shows signedOut at a sign-out during authorizations, until an authorization starts after it', () => {
      const actor = createActor(machines.session).start()
      const seen: string[] = []
      const read = () => seen.push(machines.status(actor.getSnapshot()).status)
      const [first, second, third] = [Symbol(), Symbol(), Symbol()]

      actor.send({ type: 'load' })
      actor.send({ renewing: expired, session: undefined, type: 'set' })
      actor.send({ id: first, type: 'authorize.start' })
      actor.send({ id: second, type: 'authorize.start' })
      read()
      actor.send({ type: 'signOut' })
      read()
      actor.send({ id: third, type: 'authorize.start' })
      read()
      actor.send({ id: first, type: 'authorize.end' })
      read()
      actor.send({ id: third, type: 'authorize.end' })
      read()
      actor.send({ marked: true, type: 'signOut.remote' })
      actor.send({ id: second, type: 'authorize.end' })
      read()

      expect(seen).toMatchInlineSnapshot(`
        [
          "reauthorizing",
          "signedOut",
          "pending",
          "pending",
          "signedOut",
          "signedOut",
        ]
      `)
      expect(actor.getSnapshot().context.authorizations).toMatchInlineSnapshot(
        `0`,
      )
    })

    test('ends the renewal at a refusal outside an authorization, since the refused sign-in can be another user', () => {
      const actor = createActor(machines.session).start()

      actor.send({ type: 'load' })
      actor.send({ renewing: expired, session: undefined, type: 'set' })
      actor.send({ type: 'change.refuse' })
      actor.send({ type: 'authorize.start' })

      expect(machines.status(actor.getSnapshot())).toMatchInlineSnapshot(`
        {
          "session": undefined,
          "status": "pending",
        }
      `)
      expect(actor.getSnapshot().context.renewing).toBeUndefined()
    })

    test('reads idle while every authorization waits for a callback inside it, or once one sets the session, and not while one runs alone', () => {
      const actor = createActor(machines.session).start()
      const idle: boolean[] = []

      idle.push(machines.idle(actor.getSnapshot()))
      actor.send({ type: 'authorize.start' })
      idle.push(machines.idle(actor.getSnapshot()))
      actor.send({ type: 'delegate.start' })
      idle.push(machines.idle(actor.getSnapshot()))
      actor.send({ type: 'authorize.start' })
      idle.push(machines.idle(actor.getSnapshot()))
      actor.send({ type: 'authorize.end' })
      actor.send({ type: 'delegate.end' })
      idle.push(machines.idle(actor.getSnapshot()))
      actor.send({ type: 'load' })
      actor.send({ session: renewed, type: 'set' })
      idle.push(machines.idle(actor.getSnapshot()))

      expect(idle).toMatchInlineSnapshot(`
        [
          true,
          false,
          true,
          false,
          false,
          true,
        ]
      `)
    })

    test('reads authorized once no authorization runs or one sets the session, and not while a callback inside one runs', () => {
      const actor = createActor(machines.session).start()
      const authorized: boolean[] = []

      actor.send({ type: 'authorize.start' })
      authorized.push(machines.authorized(actor.getSnapshot()))
      actor.send({ type: 'delegate.start' })
      authorized.push(machines.authorized(actor.getSnapshot()))
      actor.send({ type: 'delegate.end' })
      actor.send({ type: 'authorize.end' })
      authorized.push(machines.authorized(actor.getSnapshot()))
      actor.send({ type: 'authorize.start' })
      actor.send({ type: 'load' })
      actor.send({ session: renewed, type: 'set' })
      authorized.push(machines.authorized(actor.getSnapshot()))

      expect(authorized).toMatchInlineSnapshot(`
        [
          false,
          false,
          true,
          true,
        ]
      `)
    })

    test("reads no idle while an authorization's `before` runs, keeping the status, and through its authorization", () => {
      const actor = createActor(machines.session).start()
      actor.send({ type: 'load' })
      const seen: [boolean, string][] = []
      const push = () =>
        seen.push([
          machines.idle(actor.getSnapshot()),
          machines.status(actor.getSnapshot()).status,
        ])

      actor.send({ type: 'preflight.start' })
      push()
      actor.send({ type: 'authorize.start' })
      actor.send({ type: 'preflight.end' })
      push()
      actor.send({ type: 'authorize.end' })
      push()
      actor.send({ type: 'preflight.start' })
      actor.send({ type: 'preflight.end' })
      push()

      expect(seen).toMatchInlineSnapshot(`
        [
          [
            false,
            "signedOut",
          ],
          [
            false,
            "pending",
          ],
          [
            true,
            "signedOut",
          ],
          [
            true,
            "signedOut",
          ],
        ]
      `)
    })

    test('shows signedOut at a sign-out during a renewal, and keeps it when the authorization ends', () => {
      const actor = createActor(machines.session).start()
      actor.send({ type: 'authorize.start' })
      actor.send({ renewing: expired, session: undefined, type: 'set' })

      actor.send({ type: 'signOut' })
      const during = actor.getSnapshot().value
      actor.send({ type: 'authorize.end' })

      expect(during).toBe('signedOut')
      expect(actor.getSnapshot().value).toBe('signedOut')
      expect(actor.getSnapshot().context.renewing).toBeUndefined()
    })

    test("keeps a session that a change set before the store's session loaded", () => {
      const actor = createActor(machines.session).start()

      actor.send({ session: renewed, signIn: true, type: 'set' })
      actor.send({ expired: true, session: expired, type: 'hydrate' })

      expect(actor.getSnapshot().context.session).toBe(renewed)
      expect(actor.getSnapshot().value).toBe('signedIn')
    })

    test('shows a session whose access key holds from a read of the store that completes after load, and none that expired', () => {
      const valid = createActor(machines.session).start()
      const stale = createActor(machines.session).start()
      valid.send({ type: 'load' })
      stale.send({ type: 'load' })

      valid.send({ expired: false, session: renewed, type: 'hydrate' })
      stale.send({ expired: true, session: expired, type: 'hydrate' })

      expect(machines.status(valid.getSnapshot())).toEqual({
        session: renewed,
        status: 'signedIn',
      })
      expect(stale.getSnapshot().value).toBe('signedOut')
      expect(stale.getSnapshot().context.session).toBeUndefined()
    })

    test('counts each change, sign-in, and sign-out, a joined sign-out too, and records the version of the last sign-out', () => {
      const actor = createActor(machines.session).start()

      actor.send({ session: renewed, signIn: true, type: 'set' })
      actor.send({ everywhere: false, type: 'signOut.start' })
      actor.send({ type: 'signOut' })
      actor.send({ everywhere: false, type: 'signOut.join' })
      const { signedOut, signIns, signOuts, version } =
        actor.getSnapshot().context

      expect({ signedOut, signIns, signOuts, version }).toMatchInlineSnapshot(`
        {
          "signIns": 1,
          "signOuts": 2,
          "signedOut": 2,
          "version": 2,
        }
      `)
    })

    test('counts the runs that emptied the session apart from joins, and the starts of runs and the messages that arrived during them apart from both', () => {
      const actor = createActor(machines.session).start()
      const counts = () => {
        const { cleared, interrupts, signOuts } = actor.getSnapshot().context
        return { cleared, interrupts, signOuts }
      }

      actor.send({ session: renewed, signIn: true, type: 'set' })
      actor.send({ everywhere: false, type: 'signOut.start' })
      const started = counts()
      actor.send({ everywhere: false, type: 'signOut.join' })
      const joined = counts()
      actor.send({ type: 'signOut.interrupt' })
      const interrupted = counts()
      actor.send({ type: 'signOut' })
      const emptied = counts()

      expect({ emptied, interrupted, joined, started }).toMatchInlineSnapshot(`
        {
          "emptied": {
            "cleared": 1,
            "interrupts": 2,
            "signOuts": 2,
          },
          "interrupted": {
            "cleared": 0,
            "interrupts": 2,
            "signOuts": 1,
          },
          "joined": {
            "cleared": 0,
            "interrupts": 1,
            "signOuts": 1,
          },
          "started": {
            "cleared": 0,
            "interrupts": 1,
            "signOuts": 0,
          },
        }
      `)
    })

    test('records a sign-out in progress from its first run to its last, with the latest scope and the logouts that run', () => {
      const actor = createActor(machines.session).start()

      actor.send({ everywhere: false, type: 'signOut.start' })
      actor.send({ everywhere: true, type: 'signOut.start' })
      const both = actor.getSnapshot().context
      actor.send({ everywhere: false, type: 'signOut.finish' })
      const last = actor.getSnapshot().context
      actor.send({ everywhere: true, type: 'signOut.finish' })
      const none = actor.getSnapshot().context

      expect([both, last, none].map((context) => context.signingOut))
        .toMatchInlineSnapshot(`
          [
            {
              "everywhere": true,
              "pending": 2,
              "runs": 2,
            },
            {
              "everywhere": true,
              "pending": 1,
              "runs": 1,
            },
            undefined,
          ]
        `)
      expect([both, last, none].map((context) => context.logouts))
        .toMatchInlineSnapshot(`
          [
            {
              "ended": 0,
              "refused": 0,
              "remote": 0,
              "running": 1,
              "started": 1,
              "succeeded": 0,
              "unknown": 0,
            },
            {
              "ended": 0,
              "refused": 0,
              "remote": 0,
              "running": 1,
              "started": 1,
              "succeeded": 0,
              "unknown": 0,
            },
            {
              "ended": 0,
              "refused": 0,
              "remote": 0,
              "running": 0,
              "started": 1,
              "succeeded": 0,
              "unknown": 0,
            },
          ]
        `)
    })

    test('joins a sign-out in progress that has not emptied the session yet, even after a change, since its emptying overtakes it', () => {
      const join = { everywhere: true, type: 'signOut.join' } as const
      const started = createActor(machines.session).start()
      started.send({ everywhere: true, type: 'signOut.start' })
      const before = started.getSnapshot().can(join)
      started.send({ session: renewed, signIn: true, type: 'set' })
      const changed = started.getSnapshot().can(join)
      started.send({ type: 'signOut' })
      const emptied = started.getSnapshot().can(join)
      started.send({ session: renewed, signIn: true, type: 'set' })
      const followed = started.getSnapshot().can(join)

      expect({ before, changed, emptied, followed }).toMatchInlineSnapshot(`
        {
          "before": true,
          "changed": true,
          "emptied": true,
          "followed": false,
        }
      `)
    })

    test("joins no sign-out in progress once another context's sign-in waits for it, and ends the wait at the sign-out that starts instead", () => {
      const join = { everywhere: false, type: 'signOut.join' } as const
      const actor = createActor(machines.session).start()

      actor.send({ everywhere: false, type: 'signOut.start' })
      actor.send({ type: 'signOut' })
      const before = actor.getSnapshot().can(join)
      actor.send({ type: 'signIn.defer' })
      const waiting = actor.getSnapshot().can(join)
      actor.send({ everywhere: false, type: 'signOut.start' })
      const { arrival } = actor.getSnapshot().context

      expect({ arrival, before, waiting }).toMatchInlineSnapshot(`
        {
          "arrival": undefined,
          "before": true,
          "waiting": false,
        }
      `)
    })

    test('joins a sign-out in progress only while no change followed it, and only for a scope that it serves', () => {
      const join = (everywhere: boolean) =>
        ({ everywhere, type: 'signOut.join' }) as const
      const idle = createActor(machines.session).start()
      const local = createActor(machines.session).start()
      const global = createActor(machines.session).start()
      const followed = createActor(machines.session).start()
      local.send({ everywhere: false, type: 'signOut.start' })
      local.send({ type: 'signOut' })
      global.send({ everywhere: true, type: 'signOut.start' })
      global.send({ type: 'signOut' })
      followed.send({ everywhere: false, type: 'signOut.start' })
      followed.send({ type: 'signOut' })
      followed.send({ session: renewed, signIn: true, type: 'set' })

      const joins = {
        followed: followed.getSnapshot().can(join(false)),
        global: [
          global.getSnapshot().can(join(false)),
          global.getSnapshot().can(join(true)),
        ],
        idle: idle.getSnapshot().can(join(false)),
        local: [
          local.getSnapshot().can(join(false)),
          local.getSnapshot().can(join(true)),
        ],
      }
      const before = local.getSnapshot().context.signOuts
      local.send(join(true))

      expect(joins).toMatchInlineSnapshot(`
        {
          "followed": false,
          "global": [
            true,
            true,
          ],
          "idle": false,
          "local": [
            true,
            false,
          ],
        }
      `)
      expect(local.getSnapshot().context.signOuts).toBe(before)
    })

    test('sets the signed-out mark at a sign-out without everywhere, and clears it at a sign-out with it and at a commit', () => {
      const actor = createActor(machines.session).start()

      actor.send({ everywhere: false, type: 'signOut.start' })
      const local = actor.getSnapshot().context.marked
      actor.send({ type: 'change.commit' })
      const committed = actor.getSnapshot().context.marked
      actor.send({ everywhere: false, type: 'signOut.start' })
      actor.send({ everywhere: true, type: 'signOut.start' })
      const global = actor.getSnapshot().context.marked

      expect([local, committed, global]).toEqual([true, false, false])
    })

    test("clears the instance's copy of the signed-out mark when it adopts another tab's session, and keeps it for an adopted sign-out", () => {
      const actor = createActor(machines.session).start()
      actor.send({ everywhere: false, type: 'signOut.start' })
      actor.send({ everywhere: false, type: 'signOut.finish' })

      actor.send({
        renewing: undefined,
        session: undefined,
        signIn: false,
        type: 'adopt',
      })
      const emptied = actor.getSnapshot().context.marked
      // A tab that signed out holds no session, so the adoption of another tab's sign-in is no switch.
      actor.send({ session: renewed, signIn: false, type: 'adopt' })
      const adopted = actor.getSnapshot().context.marked

      expect({ adopted, emptied }).toMatchInlineSnapshot(`
        {
          "adopted": false,
          "emptied": true,
        }
      `)
    })

    test('sets the signed-out mark when a sign-out with everywhere rejects, unless a sign-in followed', () => {
      const actor = createActor(machines.session).start()
      actor.send({ everywhere: true, type: 'signOut.start' })

      actor.send({ type: 'signOut.reject' })
      const rejected = actor.getSnapshot().context.marked
      actor.send({ type: 'change.commit' })
      actor.send({ session: renewed, signIn: true, type: 'set' })
      actor.send({ type: 'signOut.reject' })
      const signedIn = actor.getSnapshot().context.marked

      expect({ rejected, signedIn }).toEqual({
        rejected: true,
        signedIn: false,
      })
    })

    test('counts the logout that succeeded, and none for the run whose logout Tempo ID refused', () => {
      const actor = createActor(machines.session).start()

      actor.send({ everywhere: true, type: 'signOut.start' })
      actor.send({ everywhere: true, type: 'signOut.finish' })
      const refused = actor.getSnapshot().context.logouts
      actor.send({ everywhere: true, type: 'signOut.start' })
      actor.send({ type: 'logout.succeed' })
      const succeeded = actor.getSnapshot().context.logouts
      actor.send({ everywhere: true, type: 'signOut.finish' })
      const ended = actor.getSnapshot().context.logouts

      expect([refused, succeeded, ended]).toMatchInlineSnapshot(`
        [
          {
            "ended": 0,
            "refused": 0,
            "remote": 0,
            "running": 0,
            "started": 1,
            "succeeded": 0,
            "unknown": 0,
          },
          {
            "ended": 0,
            "refused": 0,
            "remote": 0,
            "running": 1,
            "started": 2,
            "succeeded": 1,
            "unknown": 0,
          },
          {
            "ended": 0,
            "refused": 0,
            "remote": 0,
            "running": 0,
            "started": 2,
            "succeeded": 1,
            "unknown": 0,
          },
        ]
      `)
    })

    test('counts the logout of unknown outcome, in a run and outside one', () => {
      const actor = createActor(machines.session).start()

      actor.send({ everywhere: true, type: 'signOut.start' })
      actor.send({ type: 'logout.unknown' })
      const unanswered = actor.getSnapshot().context.logouts
      actor.send({ everywhere: true, type: 'signOut.finish' })
      actor.send({ type: 'logout.unknown' })
      const overtaken = actor.getSnapshot().context.logouts

      expect([unanswered, overtaken]).toMatchInlineSnapshot(`
        [
          {
            "ended": 0,
            "refused": 0,
            "remote": 0,
            "running": 1,
            "started": 1,
            "succeeded": 0,
            "unknown": 1,
          },
          {
            "ended": 0,
            "refused": 0,
            "remote": 0,
            "running": 0,
            "started": 1,
            "succeeded": 0,
            "unknown": 2,
          },
        ]
      `)
    })

    test("counts another tab's logout as one that started, and none that runs here", () => {
      const actor = createActor(machines.session).start()

      actor.send({ type: 'logout.remote' })

      expect(actor.getSnapshot().context.logouts).toEqual({
        ended: 0,
        refused: 0,
        remote: 1,
        running: 0,
        started: 1,
        succeeded: 0,
        unknown: 0,
      })
      expect(actor.getSnapshot().context.signingOut).toBeUndefined()
    })

    test("counts the end of another tab's logout apart from its start", () => {
      const actor = createActor(machines.session).start()

      actor.send({ type: 'logout.remote' })
      actor.send({ type: 'logout.remote_end' })

      expect(actor.getSnapshot().context.logouts).toEqual({
        ended: 1,
        refused: 0,
        remote: 1,
        running: 0,
        started: 1,
        succeeded: 0,
        unknown: 0,
      })
    })

    test("counts another tab's logout that revoked no token apart from its start", () => {
      const actor = createActor(machines.session).start()

      actor.send({ type: 'logout.remote' })
      actor.send({ type: 'logout.remote_refuse' })

      expect(actor.getSnapshot().context.logouts).toEqual({
        ended: 0,
        refused: 1,
        remote: 1,
        running: 0,
        started: 1,
        succeeded: 0,
        unknown: 0,
      })
    })

    test("holds reauthorizing when another tab empties the expired session during this tab's authorization, then signedIn with the new session", () => {
      const actor = createActor(machines.session).start()
      actor.send({ type: 'authorize.start' })
      actor.send({ expired: true, session: expired, type: 'hydrate' })

      actor.send({
        renewing: expired,
        session: undefined,
        signIn: false,
        type: 'adopt',
      })
      const renewing = machines.status(actor.getSnapshot())
      actor.send({ session: renewed, type: 'set' })
      actor.send({ type: 'authorize.end' })

      expect(renewing).toEqual({ session: expired, status: 'reauthorizing' })
      expect(machines.status(actor.getSnapshot())).toEqual({
        session: renewed,
        status: 'signedIn',
      })
    })

    test("sets another tab's session and sign-out without a write, and counts the sign-out", () => {
      const saved: (string | undefined)[] = []
      const actor = createActor(
        machines.session.provide({
          actions: {
            save: (args) => {
              saved.push(args.context.session?.refreshToken)
            },
          },
        }),
      ).start()

      actor.send({ session: renewed, signIn: true, type: 'adopt' })
      const adopted = machines.status(actor.getSnapshot())
      actor.send({ marked: true, type: 'signOut.remote' })
      const { signedOut, signIns, signOuts, version } =
        actor.getSnapshot().context

      expect(adopted).toEqual({ session: renewed, status: 'signedIn' })
      expect(actor.getSnapshot().value).toBe('signedOut')
      expect({ signedOut, signIns, signOuts, version }).toMatchInlineSnapshot(`
        {
          "signIns": 1,
          "signOuts": 1,
          "signedOut": 2,
          "version": 2,
        }
      `)
      expect(saved).toEqual([])
    })

    test("holds the signed-out mark at another tab's sign-out without `everywhere`, so a call with `reauthorize` holds no status", () => {
      const actor = createActor(machines.session).start()

      actor.send({ session: renewed, signIn: true, type: 'adopt' })
      actor.send({ marked: true, type: 'signOut.remote' })
      const app = machines.declined(actor.getSnapshot())
      actor.send({ marked: false, type: 'signOut.remote' })
      const kept = machines.declined(actor.getSnapshot())
      actor.send({ session: renewed, signIn: true, type: 'adopt' })
      actor.send({ marked: false, type: 'signOut.remote' })
      const everywhere = machines.declined(actor.getSnapshot())

      expect({ app, everywhere, kept }).toMatchInlineSnapshot(`
        {
          "app": true,
          "everywhere": false,
          "kept": true,
        }
      `)
    })

    test('declines an authorization while a sign-out with `everywhere` of the instance runs, and no more once it finishes', () => {
      const actor = createActor(machines.session).start()

      actor.send({ session: renewed, signIn: true, type: 'set' })
      actor.send({ everywhere: true, type: 'signOut.start' })
      const started = machines.declined(actor.getSnapshot())
      actor.send({ type: 'signOut' })
      const running = machines.declined(actor.getSnapshot())
      actor.send({ everywhere: true, type: 'signOut.finish' })
      const finished = machines.declined(actor.getSnapshot())

      expect({ finished, running, started }).toMatchInlineSnapshot(`
        {
          "finished": false,
          "running": true,
          "started": false,
        }
      `)
    })

    test("departs while another tab's logout runs after its sign-out, until its end, its refusal, or a sign-in here", () => {
      const actor = createActor(machines.session).start()
      actor.send({ session: renewed, signIn: true, type: 'adopt' })
      actor.send({ marked: false, type: 'signOut.remote' })
      const signedOut = actor.getSnapshot()
      actor.send({ session: renewed, signIn: true, type: 'set' })
      const ended = { ended: true, refused: false }
      const refused = { ended: false, refused: true }
      const running = { ended: false, refused: false }

      expect({
        ended: machines.departing(signedOut, { starts: [ended] }),
        none: machines.departing(signedOut, { starts: [] }),
        refused: machines.departing(signedOut, { starts: [refused] }),
        running: machines.departing(signedOut, { starts: [ended, running] }),
        signedIn: machines.departing(actor.getSnapshot(), {
          starts: [running],
        }),
      }).toMatchInlineSnapshot(`
        {
          "ended": false,
          "none": false,
          "refused": false,
          "running": true,
          "signedIn": false,
        }
      `)
    })

    test('requests a write at each change and at save, with the session of that change, and none at hydrate or load', () => {
      const saved: (string | undefined)[] = []
      const actor = createActor(
        machines.session.provide({
          actions: {
            save: ({ context }) => {
              saved.push(context.session?.refreshToken)
            },
          },
        }),
      ).start()

      actor.send({ expired: true, session: expired, type: 'hydrate' })
      actor.send({ type: 'load' })
      actor.send({ session: renewed, type: 'set' })
      actor.send({ type: 'save' })
      actor.send({ everywhere: false, type: 'signOut.start' })
      actor.send({ type: 'signOut' })
      actor.send({ type: 'signOut.empty' })
      actor.send({ everywhere: false, type: 'signOut.join' })
      actor.send({ type: 'change.commit' })
      actor.send({ type: 'logout.remote' })
      actor.send({ everywhere: false, type: 'signOut.finish' })

      expect(saved).toMatchInlineSnapshot(`
        [
          "renewed",
          "renewed",
          undefined,
          undefined,
        ]
      `)
    })

    test('requests no write at a set of a session that the store holds, and sets it', () => {
      const saved: (string | undefined)[] = []
      const actor = createActor(
        machines.session.provide({
          actions: {
            save: (args) => {
              saved.push(args.context.session?.refreshToken)
            },
          },
        }),
      ).start()

      actor.send({ session: expired, type: 'set' })
      actor.send({ saved: true, session: renewed, type: 'set' })

      const { session, version } = actor.getSnapshot().context
      expect({
        saved,
        session: session?.refreshToken,
        value: actor.getSnapshot().value,
        version,
      }).toMatchInlineSnapshot(`
        {
          "saved": [
            "expired",
          ],
          "session": "renewed",
          "value": "signedIn",
          "version": 2,
        }
      `)
    })
  })

  describe('expiry', () => {
    test("changes to signedOut at the expiry of the session's access keys, keeps the session, and changes to signedIn for the next session", async () => {
      const actor = createActor(
        machines.session.provide({ delays: { expiry: 0 } }),
      ).start()
      const statuses: string[] = []
      actor.subscribe((snapshot) => statuses.push(String(snapshot.value)))

      actor.send({ session: renewed, type: 'set' })
      await expect
        .poll(() => actor.getSnapshot().value, { timeout: 1_000 })
        .toBe('signedOut')
      const held = actor.getSnapshot().context.session
      actor.send({ session: other, type: 'set' })

      expect(held).toBe(renewed)
      expect(statuses).toEqual(['signedIn', 'signedOut', 'signedIn'])
    })
  })

  describe('expiresAt', () => {
    /** Returns an access key that expires at `expiry`, in Unix seconds, or never without one. */
    const accessKey = (expiry?: number) => {
      const owner = Secp256k1.randomPrivateKey()
      const authorization = KeyAuthorization.from({
        address: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
        ),
        chainId: 4217n,
        ...(expiry ? { expiry } : {}),
        type: 'secp256k1',
      })
      const signature = Secp256k1.sign({
        payload: KeyAuthorization.getSignPayload(authorization),
        privateKey: owner,
      })
      return {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 4217,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
      }
    }

    const cases = [
      ['an access key', { accessKey: accessKey(100) }, 100_000],
      [
        'an access key and a later one on another chain',
        { accessKey: accessKey(100), accessKeys: [accessKey(200)] },
        200_000,
      ],
      [
        'an access key and one on another chain without an expiry',
        { accessKey: accessKey(100), accessKeys: [accessKey()] },
        Infinity,
      ],
      [
        'an access key on another chain, and no refresh token',
        { accessKeys: [accessKey(100)], refreshToken: undefined },
        100_000,
      ],
      [
        'no access key, and an access token that expires later than the access key on another chain',
        {
          accessKeys: [accessKey(100)],
          expiresAt: 300_000,
          refreshToken: undefined,
        },
        300_000,
      ],
      ['no access key, and a refresh token', {}, Infinity],
      ['no access key, and no refresh token', { refreshToken: undefined }, 1],
    ] as const

    for (const [name, fields, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.expiresAt(
          Session.from({ ...expired, ...fields }),
        )

        expect(result).toBe(expected)
      })
  })

  describe('ending', () => {
    test('keeps the ended refresh token when an unknown rotation names no successor', () => {
      const stored = Session.from({
        ...renewed,
        expiresAt: 1,
        refreshToken: undefined,
      })

      const result = machines.ending({
        before: renewed,
        current: other,
        failed: false,
        local: renewed,
        stored,
        successor: () => undefined,
      })

      expect(result.session?.refreshToken).toMatchInlineSnapshot(`"renewed"`)
      expect(result.empty).toMatchInlineSnapshot(`false`)
    })

    test("ends the later tokens that another context's refresh saved after the sign-out, and empties the store", () => {
      const later = Session.from({
        ...renewed,
        expiresAt: 3,
        refreshToken: 'r3',
      })

      const result = machines.ending({
        before: renewed,
        current: undefined,
        failed: false,
        local: renewed,
        stored: later,
      })

      expect(result).toEqual({ empty: true, kept: false, session: later })
    })

    test("ends the tokens that the rotations name in place of the ended session's, also with an earlier expiry", () => {
      const later = Session.from({
        ...renewed,
        expiresAt: renewed.expiresAt - 1,
        refreshToken: 'r3',
      })

      const result = machines.ending({
        before: renewed,
        current: undefined,
        failed: false,
        local: renewed,
        stored: later,
        successor: () => 'r3',
      })

      expect(result).toEqual({ empty: true, kept: false, session: later })
    })

    test("ends the later tokens of the session after another context's chain switch, which moved its access keys", () => {
      const accessKeyA = { chainId: 4217, keyAuthorization: { keyId: '0xA' } }
      const accessKeyB = { chainId: 42431, keyAuthorization: { keyId: '0xB' } }
      const ended = Session.from({
        ...renewed,
        accessKey: accessKeyA as never,
        accessKeys: [accessKeyB] as never,
      })
      const switched = Session.from({
        ...renewed,
        accessKey: accessKeyB as never,
        accessKeys: [accessKeyA] as never,
        expiresAt: 3,
        refreshToken: 'r3',
      })

      const result = machines.ending({
        before: ended,
        current: undefined,
        failed: false,
        local: ended,
        stored: switched,
      })

      expect(result).toEqual({ empty: true, kept: false, session: switched })
    })

    test("empties a stored copy of the ended session's own tokens", () => {
      const result = machines.ending({
        before: renewed,
        current: undefined,
        failed: false,
        local: renewed,
        stored: renewed,
      })

      expect(result).toEqual({ empty: true, kept: false, session: renewed })
    })

    test("keeps another user's later sign-in in the store, which holds the Tempo ID session", () => {
      const other = Session.from({
        ...renewed,
        refreshToken: 'other',
        user: { email: 'tempo-id-test+other@example.org', id: 'user_2' },
      })

      const result = machines.ending({
        before: renewed,
        current: undefined,
        failed: false,
        local: renewed,
        stored: other,
      })

      expect(result).toEqual({ empty: false, kept: true, session: renewed })
    })

    test('leaves a later sign-in in this instance, which the sign-out never ends', () => {
      const result = machines.ending({
        before: renewed,
        current: expired,
        failed: false,
        local: renewed,
        stored: expired,
      })

      expect(result).toEqual({ empty: false, kept: false, session: renewed })
    })

    test("ends the instance's session when the store holds none after a failed write, such as a sign-in whose save the store refused", () => {
      const result = machines.ending({
        before: undefined,
        current: undefined,
        failed: true,
        local: renewed,
        stored: undefined,
      })

      expect(result).toEqual({ empty: false, kept: false, session: renewed })
    })

    test("ends the instance's unsaved session, not another context's sign-in of the same user that the store holds after the sign-out", () => {
      const signIn = Session.from({
        ...renewed,
        refreshToken: 'r3',
        expiresAt: 3,
      })

      const result = machines.ending({
        before: undefined,
        current: undefined,
        failed: true,
        local: renewed,
        stored: signIn,
      })

      expect(result).toEqual({
        empty: false,
        kept: false,
        session: renewed,
        unsaved: undefined,
      })
    })

    test("ends another user's session that the store holds after a failed write, and the instance's unsaved session beside it", () => {
      const result = machines.ending({
        before: other,
        current: undefined,
        failed: true,
        local: renewed,
        stored: undefined,
      })

      expect(result).toEqual({
        empty: false,
        kept: false,
        session: other,
        unsaved: renewed,
      })
    })

    test("ends the newer of the instance's session and the stored one, and nothing without either", () => {
      const later = Session.from({
        ...renewed,
        expiresAt: 3,
        refreshToken: 'r3',
      })

      const newer = machines.ending({
        before: later,
        current: undefined,
        failed: false,
        local: renewed,
        stored: undefined,
      })
      const none = machines.ending({
        before: undefined,
        current: undefined,
        failed: false,
        local: undefined,
        stored: undefined,
      })

      expect(newer.session).toBe(later)
      expect(none).toEqual({ empty: false, kept: false, session: undefined })
    })
  })

  describe('ended', () => {
    const cases = [
      ['after a refusal', { refusals: 1 }, true],
      ['after a sign-out', { signOuts: 1 }, true],
      ['after a sign-in', { signIns: 1, version: 1 }, false],
      ['after no change', {}, false],
    ] as const

    for (const [name, current, expected] of cases)
      test(`returns ${expected} ${name}`, () => {
        const result = machines.ended({
          current: context(current),
          started: context(),
        })

        expect(result).toBe(expected)
      })
  })

  describe('expired', () => {
    const cases = [
      ['without a session', undefined, false, false],
      ['while the session holds', renewed, false, false],
      ["after the session's expiry", renewed, true, true],
      ['after a set empties the expired session', undefined, true, false],
    ] as const

    for (const [name, session, expire, expected] of cases)
      test(`returns ${expected} ${name}`, async () => {
        const actor = createActor(
          machines.session.provide({
            delays: { expiry: expire ? 0 : 2 ** 31 - 1 },
          }),
        ).start()
        actor.send({ session: renewed, type: 'set' })
        if (expire)
          await expect
            .poll(() => actor.getSnapshot().matches('signedOut'))
            .toBe(true)
        if (!session || !expire) actor.send({ session, type: 'set' })

        const result = machines.expired(actor.getSnapshot())

        expect(result).toBe(expected)
      })
  })

  describe('visible', () => {
    /** A saved session that time alone expired, without a refresh token to renew it. */
    const lapsed = Session.from({
      accessToken: 'lapsed',
      expiresAt: 1,
      user: expired.user,
    })
    const cases = [
      ['without a session', [], false, undefined],
      [
        'before the first load of a saved session whose access key expired',
        [{ expired: true, session: lapsed, type: 'hydrate' }],
        false,
        undefined,
      ],
      [
        "after a status subscription's load found the access key expired",
        [
          { expired: true, session: lapsed, type: 'hydrate' },
          { type: 'lapsed.loaded' },
        ],
        false,
        undefined,
      ],
      [
        'after a load found the lapsed session valid again, as after a corrected clock',
        [
          { expired: false, session: renewed, type: 'hydrate' },
          { type: 'lapsed.loaded' },
          { type: 'load', valid: true },
        ],
        false,
        renewed,
      ],
      [
        'while the session holds',
        [{ session: renewed, type: 'set' }],
        false,
        renewed,
      ],
      [
        'after the access key expired while the instance held the session',
        [{ session: renewed, type: 'set' }],
        true,
        renewed,
      ],
    ] as const

    for (const [name, events, expire, expected] of cases)
      test(`returns ${expected?.accessToken} ${name}`, async () => {
        const actor = createActor(
          machines.session.provide({
            delays: { expiry: expire ? 0 : 2 ** 31 - 1 },
          }),
        ).start()
        for (const event of events) actor.send(event)
        if (expire)
          await expect
            .poll(() => actor.getSnapshot().matches('signedOut'))
            .toBe(true)

        // The runner reads the clock: the hydrated session expired, or the timer expired it.
        const result = machines.visible(actor.getSnapshot().context, {
          expired:
            expire ||
            events.some((event) => 'expired' in event && event.expired),
        })

        expect(result).toBe(expected)
      })

    test('shows signedIn after a load found the lapsed session valid again', () => {
      const actor = createActor(machines.session).start()
      actor.send({ expired: false, session: renewed, type: 'hydrate' })
      actor.send({ type: 'lapsed.loaded' })
      actor.send({ type: 'load', valid: true })

      const result = machines.status(actor.getSnapshot())

      expect(result).toEqual({ session: renewed, status: 'signedIn' })
    })
  })

  describe('shares', () => {
    const rotation = { at: 1, from: '0xsent' }
    const cases = [
      ['after a failed read of the rotations', [], undefined, false, true],
      [
        "after a failed read of the rotations under a browser's Web Locks",
        [],
        undefined,
        true,
        false,
      ],
      [
        'when the revoked digests hold the new token',
        ['0xreceived'],
        [rotation],
        false,
        true,
      ],
      [
        'when a rotation names the new token as its successor',
        [],
        [{ ...rotation, to: 'received' }],
        false,
        true,
      ],
      [
        'when a rotation starts from the new token',
        [],
        [{ at: 1, from: '0xreceived' }],
        false,
        true,
      ],
      [
        'when no record names the new token',
        ['0xsent'],
        [rotation],
        false,
        false,
      ],
    ] as const

    for (const [name, digests, entries, spansContexts, expected] of cases)
      test(`returns ${expected} ${name}`, () => {
        const result = machines.shares({
          digest: '0xreceived',
          digests,
          entries,
          received: 'received',
          spansContexts,
        })

        expect(result).toBe(expected)
      })
  })

  describe('revokesExpired', () => {
    const rotation = { at: 10, from: '0xsent', to: 'other' }
    const base: machines.revokesExpired.Options = {
      digest: '0xreceived',
      digests: [],
      entries: [rotation],
      received: 'received',
      rotated: true,
      rotatedLocally: false,
      since: 5,
      spansContexts: false,
      stored: undefined,
    }
    const cases: readonly [
      string,
      Partial<machines.revokesExpired.Options>,
      machines.revokesExpired.ReturnType,
    ][] = [
      [
        'when the revoked digests hold the token',
        { digests: ['0xreceived'] },
        'drop',
      ],
      [
        'when queued in the store and the unanswered entry is unreadable',
        { queued: 'store', unanswered: undefined },
        'keep',
      ],
      [
        'when queued in the store and removed from the unanswered entry',
        { queued: 'store', unanswered: [] },
        'drop',
      ],
      [
        'when queued in the store and still in the unanswered entry',
        { queued: 'store', unanswered: ['received'] },
        'revoke',
      ],
      [
        'when queued in retained, no longer retained, and the unanswered entry is unreadable',
        { queued: 'retained', retained: false, unanswered: undefined },
        'keep',
      ],
      [
        'when queued in retained, no longer retained, and absent from the unanswered entry',
        { queued: 'retained', retained: false, unanswered: [] },
        'drop',
      ],
      [
        'when queued in retained, no longer retained, and moved into the unanswered entry',
        { queued: 'retained', retained: false, unanswered: ['received'] },
        'revoke',
      ],
      [
        'when queued in retained and still retained',
        { queued: 'retained', retained: true, unanswered: [] },
        'revoke',
      ],
      [
        'when queued in deferred, no longer held, and the unanswered entry is unreadable',
        { queued: 'deferred', retained: false, unanswered: undefined },
        'keep',
      ],
      [
        'when queued in deferred, no longer held, and absent from the unanswered entry',
        { queued: 'deferred', retained: false, unanswered: [] },
        'drop',
      ],
      [
        'when queued in deferred, no longer held, and moved into the unanswered entry',
        { queued: 'deferred', retained: false, unanswered: ['received'] },
        'revoke',
      ],
      [
        'when queued in deferred and still held',
        { queued: 'deferred', retained: true, unanswered: [] },
        'revoke',
      ],
      [
        'for a rotated update when the store holds the token',
        { stored: 'received' },
        'drop',
      ],
      [
        'for a rotated update when rotations name the token as successor',
        { entries: [{ ...rotation, to: 'received' }] },
        'drop',
      ],
      [
        'for a rotated update when rotations start from the token',
        { entries: [{ at: 10, from: '0xreceived' }] },
        'drop',
      ],
      [
        'for a rotated update when rotations are unreadable without Web Locks',
        { entries: undefined, spansContexts: false },
        'keep',
      ],
      [
        'for a rotated update when rotations are unreadable under Web Locks',
        { entries: undefined, spansContexts: true },
        'revoke',
      ],
      [
        'for a rotated update when rotations lack history without Web Locks',
        {
          entries: [{ at: 10, from: '0xother', truncated: true }],
          since: 5,
          spansContexts: false,
        },
        'drop',
      ],
      [
        'for a rotated update when rotations lack history under Web Locks',
        {
          entries: [{ at: 10, from: '0xother', truncated: true }],
          since: 5,
          spansContexts: true,
        },
        'revoke',
      ],
      ['for a rotated update when no record names the token', {}, 'revoke'],
      [
        'for an unrotated update when this instance rotated the token locally',
        { rotated: false, rotatedLocally: true },
        'drop',
      ],
      [
        'for an unrotated update when the store holds another refresh token',
        { rotated: false, stored: 'other' },
        'drop',
      ],
      [
        'for an unrotated update when rotations are unreadable',
        { entries: undefined, rotated: false },
        'keep',
      ],
      [
        'for an unrotated update when rotations lack history since the session was obtained',
        {
          entries: [{ at: 10, from: '0xother', truncated: true }],
          rotated: false,
          since: 5,
        },
        'drop',
      ],
      [
        'for an unrotated update when rotations rotated the token',
        { entries: [{ at: 10, from: '0xreceived' }], rotated: false },
        'drop',
      ],
      [
        'for an unrotated update when the store holds the same token and rotations show it unrotated',
        { rotated: false, stored: 'received' },
        'revoke',
      ],
      [
        'for an unrotated update when the store is empty and rotations show it unrotated',
        { rotated: false, stored: undefined },
        'revoke',
      ],
    ]

    for (const [name, overrides, expected] of cases)
      test(`returns ${expected} ${name}`, () => {
        const result = machines.revokesExpired({ ...base, ...overrides })

        expect(result).toBe(expected)
      })
  })

  describe('refusal', () => {
    // `expired` is the ended session, `renewed` its successor, and `other` another user's.
    const cases = [
      [
        'a store that holds the successor',
        {},
        renewed,
        { empty: true, session: renewed },
      ],
      ['an empty store', {}, undefined, { empty: true, session: expired }],
      [
        "a store that holds another user's session",
        {},
        other,
        { empty: false, session: expired },
      ],
      [
        'a sign-in after the refusal',
        { signIns: 1 },
        renewed,
        { empty: false, session: expired },
      ],
    ] as const

    for (const [name, current, stored, expected] of cases)
      test(`returns ${JSON.stringify({ empty: expected.empty })} for ${name}`, () => {
        const result = machines.refusal({
          current: context(current),
          ended: expired,
          refused: context(),
          stored,
        })

        expect(result).toEqual(expected)
      })
  })

  describe('refused', () => {
    const cases = [
      ['after a refusal', { refusals: 1 }, true],
      ['after a sign-out', { signOuts: 1 }, false],
      ["after another tab's change", { version: 1 }, false],
      ['after no change', {}, false],
    ] as const

    for (const [name, current, expected] of cases)
      test(`returns ${expected} ${name}`, () => {
        const result = machines.refused({
          current: context(current),
          started: context(),
        })

        expect(result).toBe(expected)
      })
  })

  describe('interrupts', () => {
    const cases = [
      ['a sign-in or a sign-out on a shared store', {}, true],
      [
        'an update, such as a refresh, on a shared store',
        { update: true },
        false,
      ],
      [
        "a sign-in or a sign-out on a local store, through the store's connect",
        { connected: true, connects: true, local: true },
        true,
      ],
      [
        "a sign-in or a sign-out without everywhere on another tab's local store",
        { connects: true, local: true },
        false,
      ],
      [
        "a sign-out with everywhere on another tab's local store",
        { connects: true, everywhere: true, local: true },
        true,
      ],
      [
        "the end of a logout on another tab's local store",
        { connects: true, local: true, logout: true },
        true,
      ],
      [
        'a sign-in or a sign-out on a local store without connect, such as from an instance in the same page',
        { local: true },
        true,
      ],
    ] as const

    for (const [name, options, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.interrupts({
          connected: undefined,
          connects: undefined,
          everywhere: undefined,
          local: undefined,
          logout: undefined,
          ...options,
        })

        expect(result).toBe(expected)
      })
  })

  describe('overtaken', () => {
    const cases = [
      ['an update, after any change', { update: true }, { version: 1 }, true],
      ['an update, after no change', { update: true }, {}, false],
      ['a restore, after a sign-in', { restore: true }, { signIns: 1 }, true],
      [
        'a restore, while a sign-out runs',
        { restore: true },
        { signingOut: { everywhere: false, pending: 0, runs: 1 } },
        true,
      ],
      [
        'a restore that started while a sign-out ran',
        { restore: true, started: { everywhere: false, pending: 0, runs: 1 } },
        {},
        true,
      ],
      ['a restore, after a sign-out', { restore: true }, { signOuts: 1 }, true],
      ['a restore, after no change', { restore: true }, {}, false],
      ['a sign-in, after a sign-in', {}, { signIns: 1, version: 1 }, false],
      [
        'a sign-in, while a sign-out runs',
        {},
        { signingOut: { everywhere: false, pending: 0, runs: 1 } },
        false,
      ],
      ['a sign-in, after a sign-out', {}, { signOuts: 1 }, true],
      [
        'a sign-in that follows a sign-out without a logout that ran as it started, after that sign-out',
        {
          followsSignOut: true,
          started: { everywhere: false, pending: 1, runs: 1 },
        },
        { cleared: 1, signOuts: 1 },
        false,
      ],
      [
        'a sign-in that follows a sign-out without a logout that ran as it started, after that sign-out and a later one',
        {
          followsSignOut: true,
          started: { everywhere: false, pending: 1, runs: 1 },
        },
        { cleared: 2, signOuts: 2 },
        true,
      ],
      [
        'a sign-in that follows a sign-out without a logout that ran as it started, after a join of that sign-out',
        {
          followsSignOut: true,
          started: { everywhere: false, pending: 1, runs: 1 },
        },
        { signOuts: 1 },
        true,
      ],
      [
        'a sign-in that follows a sign-out without a logout that ran as it started, after that sign-out and a join of it',
        {
          followsSignOut: true,
          started: { everywhere: false, pending: 1, runs: 1 },
        },
        { cleared: 1, signOuts: 2 },
        true,
      ],
      [
        "a sign-in that follows a sign-out without a logout that ran as it started, after that sign-out and the start of another, or another context's message during it",
        {
          followsSignOut: true,
          started: { everywhere: false, pending: 1, runs: 1 },
        },
        { cleared: 1, interrupts: 1, signOuts: 1 },
        true,
      ],
      [
        'a change that started while a sign-out without a logout ran, after that sign-out',
        { started: { everywhere: false, pending: 1, runs: 1 } },
        { cleared: 1, signOuts: 1 },
        true,
      ],
      [
        'a sign-in that follows a logout that ran as it started, after that sign-out',
        {
          followsSignOut: true,
          logouts: 1,
          started: { everywhere: true, pending: 1, runs: 1 },
        },
        { cleared: 1, signOuts: 1 },
        true,
      ],
      [
        "a sign-in, after the end of another tab's logout that started before it",
        { excused: 1 },
        { signOuts: 1 },
        false,
      ],
      [
        "a sign-in, after a sign-out and the end of another tab's logout that started before it",
        { excused: 1 },
        { signOuts: 2 },
        true,
      ],
      [
        "a restore, after the end of another tab's logout that started before it",
        { excused: 1, restore: true },
        { signOuts: 1 },
        true,
      ],
    ] as const

    for (const [name, change, current, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const initial = context()
        const started = context({
          logouts: {
            ...initial.logouts,
            running: 'logouts' in change ? change.logouts : 0,
          },
          signingOut: 'started' in change ? change.started : undefined,
        })

        const result = machines.overtaken({
          current: context(current),
          excused: 'excused' in change ? change.excused : 0,
          followsSignOut:
            'followsSignOut' in change ? change.followsSignOut : undefined,
          restore: 'restore' in change ? change.restore : undefined,
          started,
          update: 'update' in change ? change.update : undefined,
        })

        expect(result).toBe(expected)
      })
  })

  describe('supersedes', () => {
    const organization = {
      id: 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB',
      role: 'member',
    } as const
    /** The renewal's session, which kept the expired session's organization. */
    const kept = Session.from({
      ...renewed,
      user: { ...renewed.user!, organization },
    })
    /** A sign-in of the same user that named no organization, during the renewal. */
    const switched = Session.from({ ...renewed, accessToken: 'switched' })
    /** A refresh of the held session, which keeps its organization. */
    const refreshed = Session.from({ ...kept, accessToken: 'refreshed' })
    const base = {
      held: kept,
      implicit: true,
      latest: kept,
      renewed: undefined,
      session: renewed,
    } as const
    const cases = [
      ['the held session', {}, false],
      ['an empty store', { latest: undefined }, false],
      ["another user's sign-in", { latest: other }, true],
      [
        'a refresh of the held session, with no renewal',
        { latest: refreshed },
        false,
      ],
      [
        'a sign-in that switched the organization during a renewal',
        { held: undefined, latest: switched, renewed: expired, session: kept },
        true,
      ],
      [
        'the same switch, for a call that names its organization',
        {
          held: undefined,
          implicit: false,
          latest: switched,
          renewed: expired,
          session: kept,
        },
        false,
      ],
      [
        'the renewed session itself',
        { held: undefined, latest: expired, renewed: expired, session: kept },
        false,
      ],
    ] as const

    for (const [name, overrides, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        expect(machines.supersedes({ ...base, ...overrides })).toBe(expected)
      })
  })

  describe('organization', () => {
    const organization = {
      id: 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB',
      role: 'member',
    } as const
    /** The expired account's address, as the session stores it. */
    const address = '0x8C3b5d0e2A4f6B1c9D7e3F5a0B2c4D6e8F1a3B5c'
    /** An expired session of the organization, whose account the renewal may name. */
    const member = Session.from({
      ...expired,
      address,
      user: { ...expired.user!, organization },
    })
    const base = {
      account: undefined,
      organization: undefined,
      renewed: member,
    } as const
    const cases = [
      ['a renewal that names no account', {}, organization.id],
      [
        'a renewal of the expired account, in another letter case',
        { account: address.toLowerCase() as `0x${string}` },
        organization.id,
      ],
      [
        'a renewal of another account',
        { account: '0x1111111111111111111111111111111111111111' },
        undefined,
      ],
      [
        'a renewal that names another organization',
        { organization: 'org_7Hq2LmN9pR4sT6vW8xY0zA1b' },
        'org_7Hq2LmN9pR4sT6vW8xY0zA1b',
      ],
      [
        'a renewal that names none, as `null`',
        { organization: null },
        undefined,
      ],
      ['a call that renews no session', { renewed: undefined }, undefined],
      [
        'a renewal of a session of no organization',
        { renewed: expired },
        undefined,
      ],
    ] as const

    for (const [name, overrides, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        expect(machines.organization({ ...base, ...overrides })).toBe(expected)
      })
  })

  describe('overwrites', () => {
    const cases = [
      [
        "another context's sign-in, where none is held",
        expired,
        undefined,
        'expired',
      ],
      ["another user's session", other, renewed, 'renewed'],
      ['later tokens of the same user', renewed, expired, 'renewed'],
      ['an earlier copy of the held session', expired, renewed, undefined],
      ['the held session', renewed, renewed, undefined],
      ['an empty store', undefined, renewed, undefined],
    ] as const

    for (const [name, stored, held, expected] of cases)
      test(`returns ${expected ?? 'undefined'} for ${name}`, () => {
        const result = machines.overwrites({ held, stored })

        expect(result?.refreshToken).toBe(expected)
      })
  })

  describe('handoff', () => {
    const base = {
      held: true,
      kept: { ended: false, successor: 'k', token: 'k' },
      lacks: false,
      overwritten: { ended: false, successor: 'o', token: 'o' },
      refreshed: false,
      stored: true,
    } as const
    const cases = [
      ['no change', {}, 'yield'],
      ['a store without kept', { stored: false }, 'declined'],
      ['an instance without kept', { held: false }, 'declined'],
      ['unknown rotations', { lacks: true }, 'rotated'],
      [
        'a rotated overwritten token',
        { overwritten: { ended: false, successor: 'p', token: 'o' } },
        'rotated',
      ],
      [
        'a revoked overwritten token',
        { overwritten: { ended: true, successor: 'o', token: 'o' } },
        'rotated',
      ],
      [
        'a revoked kept token',
        { kept: { ended: true, successor: 'k', token: 'k' } },
        'kept',
      ],
      [
        'a rotated kept token',
        { kept: { ended: false, successor: undefined, token: 'k' } },
        'kept',
      ],
      ['a refresh of the replaced session', { refreshed: true }, 'kept'],
    ] as const

    for (const [name, change, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.handoff({ ...base, ...change })

        expect(result).toBe(expected)
      })
  })

  describe('yields', () => {
    /** Returns an access token that the DPoP key of thumbprint `jkt` binds. */
    const bound = (jkt: string) =>
      `e30.${btoa(JSON.stringify({ cnf: { jkt } })).replaceAll('=', '')}.sig`
    const dpop = Session.from({ ...expired, accessToken: bound('first') })
    const cases = [
      ['later tokens of the same user', expired, renewed, true],
      [
        'a later receipt of tokens that expire sooner, such as a sign-in sent before a refresh',
        Session.from({ ...renewed, receivedAt: 1 }),
        Session.from({ ...expired, receivedAt: 2 }),
        true,
      ],
      [
        'an earlier receipt of tokens that expire later, which an earlier release adopts',
        Session.from({ ...expired, receivedAt: 2 }),
        Session.from({ ...renewed, receivedAt: 1 }),
        true,
      ],
      ['the same expiry of the same user', renewed, renewed, false],
      ['earlier tokens of the same user', renewed, expired, false],
      ["another user's session", renewed, other, false],
      [
        'later tokens of the same DPoP key',
        dpop,
        Session.from({ ...renewed, accessToken: bound('first') }),
        true,
      ],
      [
        'later tokens of another DPoP key',
        dpop,
        Session.from({ ...renewed, accessToken: bound('second') }),
        false,
      ],
      ['later tokens without a DPoP key', dpop, renewed, false],
      [
        "later tokens of the user's other account",
        Session.from({ ...expired, address: `0x${'1'.repeat(40)}` }),
        Session.from({ ...renewed, address: `0x${'2'.repeat(40)}` }),
        false,
      ],
      [
        'later tokens of the same account',
        Session.from({ ...expired, address: `0x${'a'.repeat(40)}` }),
        Session.from({ ...renewed, address: `0x${'A'.repeat(40)}` }),
        true,
      ],
    ] as const

    for (const [name, kept, overwritten, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.yields({ kept, overwritten })

        expect(result).toBe(expected)
      })
  })

  describe('revokesKept', () => {
    const cases = [
      [
        'a later receipt and a later expiry',
        Session.from({ ...expired, receivedAt: 1 }),
        Session.from({ ...renewed, receivedAt: 2 }),
        true,
      ],
      [
        'a later receipt of an earlier expiry, which an earlier release rejects',
        Session.from({ ...renewed, receivedAt: 1 }),
        Session.from({ ...expired, receivedAt: 2 }),
        false,
      ],
      [
        'an earlier receipt of a later expiry, which this release can adopt back',
        Session.from({ ...expired, receivedAt: 2 }),
        Session.from({ ...renewed, receivedAt: 1 }),
        false,
      ],
      ['a later expiry without receipts', expired, renewed, true],
    ] as const

    for (const [name, kept, overwritten, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.revokesKept({ kept, overwritten })

        expect(result).toBe(expected)
      })
  })

  describe('clears', () => {
    const running = (runs: number) => ({ everywhere: false, pending: 0, runs })
    const cases = [
      ['no sign-out runs', undefined, undefined, true],
      ['a sign-out started after the change', undefined, running(1), false],
      ['a sign-out ran as the change started', running(1), running(1), true],
      [
        'another sign-out run started after the change',
        running(1),
        running(2),
        false,
      ],
      ['a sign-out run ended after the change', running(2), running(1), true],
    ] as const

    for (const [name, started, current, expected] of cases)
      test(`returns ${expected} when ${name}`, () => {
        const result = machines.clears({
          current: context({ signingOut: current }),
          started: context({ signingOut: started }),
        })

        expect(result).toBe(expected)
      })
  })

  describe('abandoned', () => {
    const context = (
      signOuts: number,
      logouts: Partial<machines.session.Context['logouts']> = {},
    ) =>
      ({
        logouts: {
          ended: 0,
          remote: 0,
          running: 0,
          started: 0,
          succeeded: 0,
          unknown: 0,
          ...logouts,
        },
        signOuts,
      }) as machines.session.Context
    const base: machines.abandoned.Options = {
      commit: { context: context(0), obtained: { ended: 0, remote: 0 } },
      current: context(1),
      disconnected: false,
      emptied: true,
      starts: [],
    }
    const cases: [string, Partial<machines.abandoned.Options>, boolean][] = [
      ['a sign-out since the commit', {}, true],
      ['no commit', { commit: undefined }, false],
      [
        'a store that holds a session, or whose read failed',
        { emptied: false },
        false,
      ],
      ['no sign-out since the commit', { current: context(0) }, false],
      [
        "another context's sign-out that erased the session",
        {
          commit: {
            context: context(0),
            erased: true,
            obtained: { ended: 0, remote: 0 },
          },
          current: context(0),
        },
        true,
      ],
      [
        'a logout that runs',
        { current: context(1, { running: 1, started: 1 }) },
        true,
      ],
      [
        'a logout that succeeded',
        { current: context(1, { started: 1, succeeded: 1 }) },
        false,
      ],
      [
        'a logout of unknown outcome',
        { current: context(1, { started: 1, unknown: 1 }) },
        false,
      ],
      [
        'a logout that Tempo ID refused',
        { current: context(1, { started: 1 }) },
        true,
      ],
      ["another tab's logout", { current: context(1, { remote: 1 }) }, false],
      [
        "another tab's logout that ended before the commit",
        {
          commit: {
            context: context(0, { ended: 1, remote: 1 }),
            obtained: { ended: 0, remote: 0 },
          },
          current: context(1, { ended: 1, remote: 1 }),
        },
        false,
      ],
      [
        "another tab's logout that started before the commit",
        {
          commit: {
            context: context(0, { remote: 1 }),
            obtained: { ended: 0, remote: 0 },
          },
          current: context(1, { remote: 1 }),
          starts: [{ refused: false, remote: 1 }],
        },
        false,
      ],
      [
        "another tab's logout that Tempo ID refused before the commit",
        {
          commit: {
            context: context(0, { remote: 1 }),
            obtained: { ended: 0, remote: 0 },
          },
          current: context(1, { remote: 1 }),
          starts: [{ refused: true, remote: 1 }],
        },
        true,
      ],
      [
        "a disconnection of the same user's session that replaced it",
        { disconnected: true },
        false,
      ],
    ]

    for (const [name, overrides, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.abandoned({ ...base, ...overrides })

        expect(result).toBe(expected)
      })
  })

  describe('adopts', () => {
    const held = {
      expiresAt: 1_000,
      refreshToken: 'R0',
      user: { id: 'a' },
    } as never
    const entries = [{ at: 0, expiresAt: 1_500, from: 'digest', to: 'R1' }]
    const cases = [
      [
        'the held token, and a later session of the same user',
        'R0',
        2_000,
        'a',
        true,
      ],
      [
        'the held token, and an earlier session of the same user',
        'R0',
        500,
        'a',
        false,
      ],
      [
        'a successor, and a later session of the same user',
        'R1',
        2_000,
        'a',
        true,
      ],
      [
        'a successor, and an earlier session of the same user',
        'R1',
        1_200,
        'a',
        false,
      ],
      ['a successor, and a session of another user', 'R1', 1_200, 'b', true],
      ['a successor without an expiry', 'R2', 2_000, 'a', false],
    ] as const

    for (const [name, refreshToken, expiresAt, user, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.adopts({
          entries,
          held,
          refreshToken,
          stored: { expiresAt, user: { id: user } } as never,
        })

        expect(result).toBe(expected)
      })

    test('returns false without a stored session', () => {
      const result = machines.adopts({
        entries,
        held,
        refreshToken: 'R0',
        stored: undefined,
      })

      expect(result).toBe(false)
    })

    describe('with receipts', () => {
      const received = {
        expiresAt: 1_000,
        receivedAt: 100,
        refreshToken: 'R0',
        user: { id: 'a' },
      } as never
      const rotated = [{ at: 200, expiresAt: 1_500, from: 'digest', to: 'R1' }]
      const cases = [
        [
          'the held token, and a later receipt and expiry',
          'R0',
          2_000,
          300,
          true,
        ],
        [
          'the held token, and a later receipt of an earlier expiry, which an earlier release keeps',
          'R0',
          500,
          300,
          false,
        ],
        [
          'the held token, and an earlier receipt of a later expiry, which this release keeps',
          'R0',
          2_000,
          50,
          false,
        ],
        ['a successor, and a receipt after its save', 'R1', 2_000, 300, true],
        [
          "a successor, and a receipt after the held token's but before the successor's save",
          'R1',
          2_000,
          150,
          false,
        ],
        [
          'a successor, and an earlier receipt of a later expiry',
          'R1',
          2_000,
          50,
          false,
        ],
        [
          'a successor, and a later receipt of an earlier expiry',
          'R1',
          1_200,
          300,
          false,
        ],
      ] as const

      for (const [name, refreshToken, expiresAt, receivedAt, expected] of cases)
        test(`returns ${expected} for ${name}`, () => {
          const result = machines.adopts({
            entries: rotated,
            held: received,
            refreshToken,
            stored: { expiresAt, receivedAt, user: { id: 'a' } } as never,
          })

          expect(result).toBe(expected)
        })
    })
  })

  describe('lacks', () => {
    const entry = (at: number, truncated?: boolean) => ({
      at,
      from: 'digest',
      ...(truncated ? { truncated } : {}),
    })
    const cases = [
      ['no rotations', [], false],
      ['a short list that starts after the read', [entry(5_000)], false],
      [
        'a truncated list that starts after the read',
        [entry(5_000, true)],
        true,
      ],
      [
        'a truncated list that starts before the read',
        [entry(500, true)],
        false,
      ],
      [
        'a truncated list that starts within one second of the read',
        [entry(1_500, true)],
        true,
      ],
      [
        'a full list that starts after the read',
        Array.from({ length: 8 }, (_, index) => entry(5_000 + index)),
        true,
      ],
      [
        'a full list that starts before the read',
        Array.from({ length: 8 }, (_, index) => entry(500 + index)),
        false,
      ],
    ] as const

    for (const [name, entries, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.lacks({ entries, since: 2_000 })

        expect(result).toBe(expected)
      })
  })

  describe('resent', () => {
    const retained = new Map([
      ['r1', 0],
      ['r2', 1],
    ])
    const cases = [
      ['no logout since the tokens entered', 1, ['r2']],
      ["another tab's logout since every token entered", 2, []],
      ['no context', undefined, ['r1', 'r2']],
    ] as const

    for (const [name, remote, expected] of cases)
      test(`returns ${JSON.stringify(expected)} for ${name}`, () => {
        expect(machines.resent({ remote, retained })).toEqual(expected)
      })
  })

  describe('outlived', () => {
    const marked = new Map([
      ['m1', { ended: 0, remote: 1 }],
      ['m2', { ended: 1, remote: 1 }],
    ])
    const cases = [
      [
        'no logout since the tokens entered',
        { current: { ended: 1 }, starts: [] },
        ['m1'],
      ],
      [
        "another tab's logout with an ID that started since",
        { current: { ended: 1 }, starts: [{ refused: false, remote: 2 }] },
        ['m1', 'm2'],
      ],
      [
        "another tab's logout with an ID that Tempo ID refused",
        { current: { ended: 1 }, starts: [{ refused: true, remote: 2 }] },
        ['m1'],
      ],
      [
        "another tab's logout with an ID that started before the tokens entered",
        { current: { ended: 1 }, starts: [{ refused: false, remote: 1 }] },
        ['m1'],
      ],
      [
        "another tab's logout that ended since",
        { current: { ended: 2 }, starts: [] },
        ['m1', 'm2'],
      ],
    ] as const

    for (const [name, options, expected] of cases)
      test(`returns ${JSON.stringify(expected)} for ${name}`, () => {
        expect(machines.outlived({ ...options, marked })).toEqual(expected)
      })
  })

  describe('retains', () => {
    const base = {
      live: ['u1'],
      logouts: 3,
      persisted: undefined,
      retained: new Map<string, number>(),
      unsaved: ['u1'],
    }
    const cases = [
      ['an unsaved token without an answer', {}, [['u1', 3]]],
      ['an unanswered entry that the store took', { persisted: ['u1'] }, []],
      [
        'an unanswered entry that holds only the later tokens',
        { live: ['u1', 'u2'], persisted: ['u2'], unsaved: ['u1', 'u2'] },
        [['u1', 3]],
      ],
      ['an answered revocation', { live: [] }, []],
      [
        "a live token of a saved session, which the sign-out's own revocation left",
        { live: ['s1'], unsaved: ['s1'] },
        [['s1', 3]],
      ],
      [
        'a live token of an earlier sign-out, which the refused entry still holds',
        { unsaved: [] },
        [],
      ],
      [
        'a retained token without an answer again, which keeps its count',
        { retained: new Map([['u0', 1]]), live: ['u0'], unsaved: [] },
        [['u0', 1]],
      ],
      [
        'a retained token that received its answer',
        { retained: new Map([['u0', 1]]) },
        [['u1', 3]],
      ],
    ] as const

    for (const [name, values, expected] of cases)
      test(`returns ${JSON.stringify(expected)} for ${name}`, () => {
        const result = machines.retains({ ...base, ...values })

        expect([...result]).toEqual(expected)
      })
  })

  describe('ahead', () => {
    const base = {
      entry: ['earlier'],
      erased: true,
      page: false,
      pending: ['earlier'],
      serialized: true,
      token: 'own',
    } as const
    const cases = [
      ['a sign-out outside a page', {}, ['earlier', 'own']],
      ['a page', { page: true }, undefined],
      ['an unreadable entry', { entry: undefined }, undefined],
      ['a session that the store still holds', { erased: false }, undefined],
      [
        'a store without a lock that serializes its sign-outs',
        { serialized: false },
        undefined,
      ],
      ['no session to revoke', { token: undefined }, undefined],
    ] as const

    for (const [name, values, expected] of cases)
      test(name, () => {
        expect(machines.ahead({ ...base, ...values })).toEqual(expected)
      })

    test('leaves a full entry intact until the pending revocations answer', () => {
      const pending = Array.from({ length: 16 }, (_, index) => String(index))

      const ahead = machines.ahead({ ...base, entry: pending, pending })

      expect(ahead).toMatchInlineSnapshot(`undefined`)
    })
  })

  describe('sameTokens', () => {
    const cases = [
      ['two empty lists', [], [], true],
      ['equal lists', ['a', 'b'], ['a', 'b'], true],
      ['another order', ['a', 'b'], ['b', 'a'], false],
      ['a longer list', ['a'], ['a', 'b'], false],
    ] as const

    for (const [name, tokens, others, expected] of cases)
      test(name, () => {
        expect(machines.sameTokens(tokens, others)).toBe(expected)
      })
  })

  describe('replacedTokens', () => {
    const session = (refreshToken: string) =>
      Session.from({
        accessToken: `access-${refreshToken}`,
        expiresAt: 2,
        refreshToken,
        user: { email: 'tempo-id-test+session@example.org', id: 'user_1' },
      })
    const held = { grantId: 'grant-1', session: session('held') }
    const latest = { grantId: 'grant-2', session: session('latest') }
    const base: machines.replacedTokens.Options = {
      earlier: [held],
      ended: latest.session,
      entries: [],
      held: [{ grantId: 'grant-1', session: undefined }, latest],
      remote: false,
      revoked: undefined,
      since: 2_000,
      successor: (token) => token,
    }
    const cases: [
      name: string,
      values: Partial<machines.replacedTokens.Options>,
      expected: string[],
    ][] = [
      ['the token of an earlier grant', {}, ['held']],
      [
        'a token that two records hold once',
        { earlier: [held, held] },
        ['held'],
      ],
      ['nothing for a sign-out that ends no session', { ended: undefined }, []],
      ['nothing for its own session', { ended: held.session }, []],
      ['nothing for a disconnection', { revoked: 'other' }, []],
      [
        'nothing for a refresh, which keeps the grant',
        { earlier: [{ ...held, grantId: 'grant-2' }] },
        [],
      ],
      [
        'nothing for the predecessor of a session that the store keeps',
        {
          earlier: [held, latest],
          held: [{ grantId: 'grant-1', session: session('refreshed') }],
        },
        [],
      ],
      [
        'nothing for an earlier session without a grant',
        { earlier: [{ ...held, grantId: undefined }] },
        [],
      ],
      [
        'nothing for an ended session without a grant',
        { held: [{ ...latest, grantId: undefined }] },
        [],
      ],
      ['nothing for a rotated token', { successor: () => 'rotated' }, []],
      ['nothing without the rotations', { entries: undefined }, []],
      ["nothing after another tab's logout", { remote: true }, []],
    ]
    for (const [name, values, expected] of cases)
      test(`returns ${name}`, () => {
        const result = machines.replacedTokens({ ...base, ...values })

        expect(result).toEqual(expected)
      })
  })

  describe('waits', () => {
    const commit = {
      context: { signOuts: 1 },
      grantId: 'grant-1',
      successorGrantId: 'grant-2',
    }
    const stored = (grantId: string | undefined) => ({
      grantId,
      session: Session.from({
        accessToken: 'access',
        expiresAt: 2,
        refreshToken: 'refresh',
        user: { email: 'tempo-id-test+session@example.org', id: 'user_1' },
      }),
    })
    const empty = { grantId: undefined, session: undefined }
    const cases: [
      name: string,
      values: Partial<machines.waits.Options>,
      expected: boolean,
    ][] = [
      ['no commit', { commit: undefined }, false],
      ['a failed read', { record: undefined }, false],
      [
        'a replaced session without a grant',
        { commit: { ...commit, grantId: undefined } },
        false,
      ],
      [
        'a stored session without a grant',
        { record: stored(undefined) },
        false,
      ],
      [
        'a stored session of the same grant',
        { record: stored('grant-1') },
        false,
      ],
      [
        'a stored session of another grant',
        { current: { signOuts: 2 }, record: stored('grant-3') },
        true,
      ],
      [
        'an empty store after a successor without a grant',
        { commit: { ...commit, successorGrantId: undefined } },
        false,
      ],
      [
        'an empty store after a successor of the same grant',
        { commit: { ...commit, successorGrantId: 'grant-1' } },
        false,
      ],
      ['an empty store after a sign-out', { current: { signOuts: 2 } }, false],
      ['an empty store without a sign-out', {}, true],
    ]
    for (const [name, values, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.waits({
          commit,
          current: { signOuts: 1 },
          record: empty,
          ...values,
        })

        expect(result).toBe(expected)
      })
  })

  describe('revocable', () => {
    const rotation = { at: 5_000, from: 'digest', to: 'r2' }
    const base = {
      entries: [],
      held: true,
      live: 'r1',
      remote: false,
      revoked: undefined,
      since: 2_000,
      token: 'r1',
    } as const
    const cases = [
      ['an unrotated token', {}, true],
      ['no token', { token: undefined }, false],
      ['a token that Tempo ID revoked already', { revoked: 'r1' }, false],
      [
        "another tab's logout since the instance obtained the token",
        { remote: true },
        false,
      ],
      ['unreadable rotations', { entries: undefined }, false],
      [
        'a full list that can lack the rotation',
        { entries: Array.from({ length: 8 }, () => rotation) },
        false,
      ],
      [
        'a token that another context rotated',
        { entries: [rotation], live: 'r2' },
        false,
      ],
      ['a token whose lineage is unknown', { live: undefined }, false],
      [
        'a token that no store held, with unreadable rotations',
        { entries: undefined, held: false, live: undefined },
        true,
      ],
      [
        'a token that no store held, with a list that can lack the rotation',
        {
          entries: Array.from({ length: 8 }, () => rotation),
          held: false,
        },
        true,
      ],
      [
        "a token that no store held, after another tab's logout",
        { held: false, remote: true },
        false,
      ],
      [
        'a token that no store held, which Tempo ID revoked already',
        { held: false, revoked: 'r1' },
        false,
      ],
    ] as const

    for (const [name, values, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.revocable({ ...base, ...values })

        expect(result).toBe(expected)
      })
  })

  describe('restored', () => {
    const none = { remote: 0, running: 0, started: 0, succeeded: 0, unknown: 0 }
    const cases = [
      ['no logout overlapped', none, none, false],
      [
        'a logout of this instance runs',
        none,
        { remote: 0, running: 1, started: 1, succeeded: 0, unknown: 0 },
        undefined,
      ],
      [
        'Tempo ID refused a logout of this instance',
        none,
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 0 },
        false,
      ],
      [
        'Tempo ID refused a logout that ran at the start',
        { remote: 0, running: 1, started: 1, succeeded: 0, unknown: 0 },
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 0 },
        false,
      ],
      [
        'a logout of this instance succeeded, and its run continues',
        none,
        { remote: 0, running: 1, started: 1, succeeded: 1, unknown: 0 },
        true,
      ],
      [
        'a logout of this instance succeeded, and Tempo ID refused a later one',
        none,
        { remote: 0, running: 0, started: 2, succeeded: 1, unknown: 0 },
        true,
      ],
      [
        'a logout succeeded before the start, and Tempo ID refused a later one',
        { remote: 0, running: 0, started: 1, succeeded: 1, unknown: 0 },
        { remote: 0, running: 0, started: 2, succeeded: 1, unknown: 0 },
        false,
      ],
      [
        'a logout of this instance has an unknown outcome, and its run continues',
        none,
        { remote: 0, running: 1, started: 1, succeeded: 0, unknown: 1 },
        true,
      ],
      [
        "a logout of this instance has an unknown outcome, such as an overtaken sign-in's",
        none,
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 1 },
        true,
      ],
      [
        'a logout had an unknown outcome before the start, and Tempo ID refused a later one',
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 1 },
        { remote: 0, running: 0, started: 2, succeeded: 0, unknown: 1 },
        false,
      ],
      [
        "another tab's logout started",
        none,
        { remote: 1, running: 0, started: 1, succeeded: 0, unknown: 0 },
        true,
      ],
      [
        "another tab's logout started, and one of this instance runs",
        none,
        { remote: 1, running: 1, started: 2, succeeded: 0, unknown: 0 },
        true,
      ],
      [
        "another tab's logout ended",
        none,
        {
          ended: 1,
          remote: 0,
          running: 0,
          started: 0,
          succeeded: 0,
          unknown: 0,
        },
        true,
      ],
      [
        "another tab's logout that started before ended",
        { remote: 1, running: 0, started: 1, succeeded: 0, unknown: 0 },
        {
          ended: 1,
          remote: 1,
          running: 0,
          started: 1,
          succeeded: 0,
          unknown: 0,
        },
        true,
      ],
    ] as const

    for (const [name, started, current, expected] of cases)
      test(`returns ${expected} when ${name}`, () => {
        const result = machines.restored({
          current: context({ logouts: { ended: 0, refused: 0, ...current } }),
          started: context({ logouts: { ended: 0, refused: 0, ...started } }),
          starts: [],
        })

        expect(result).toBe(expected)
      })

    // Each start names the count of other tabs' logouts once it started, and whether its refusal
    // counted. One logout of another tab started since the restore started, unless a case says two.
    const refusals = [
      [
        "another tab's logout with an ID that Tempo ID refused",
        1,
        [{ refused: true, remote: 1 }],
        false,
      ],
      [
        "another tab's logout with an ID that reported no refusal",
        1,
        [{ refused: false, remote: 1 }],
        true,
      ],
      [
        "another tab's logout without an ID beside one that Tempo ID refused",
        2,
        [{ refused: true, remote: 1 }],
        true,
      ],
    ] as const

    for (const [name, remote, starts, expected] of refusals)
      test(`returns ${expected} when ${name}`, () => {
        const result = machines.restored({
          current: context({
            logouts: { ...none, ended: 0, refused: 1, remote, started: 0 },
          }),
          started: context({ logouts: { ...none, ended: 0, refused: 0 } }),
          starts,
        })

        expect(result).toBe(expected)
      })
  })

  describe('covered', () => {
    // Each start names the count of other tabs' logouts once it started, and whether its refusal
    // counted. The session's baseline holds 1 logout that started and none that ended.
    const cases = [
      ['no logout of another tab started', 0, [], false],
      [
        "another tab's logout started",
        0,
        [{ refused: false, remote: 2 }],
        true,
      ],
      [
        "another tab's logout started, and Tempo ID refused it",
        0,
        [{ refused: true, remote: 2 }],
        false,
      ],
      [
        "another tab's logout started before, and Tempo ID refused it after",
        0,
        [{ refused: true, remote: 1 }],
        false,
      ],
      [
        "another tab's logout started before, and Tempo ID refused it after one more started",
        0,
        [
          { refused: true, remote: 1 },
          { refused: false, remote: 2 },
        ],
        true,
      ],
      [
        'two logouts of other tabs started, and Tempo ID refused one',
        0,
        [
          { refused: true, remote: 2 },
          { refused: false, remote: 3 },
        ],
        true,
      ],
      ["another tab's logout without an ID started", 0, [], false],
      ["another tab's logout ended", 1, [], true],
    ] as const

    for (const [name, ended, starts, expected] of cases)
      test(`returns ${expected} when ${name}`, () => {
        const result = machines.covered({
          current: { ended },
          obtained: { ended: 0, remote: 1 },
          starts,
        })

        expect(result).toBe(expected)
      })
  })

  describe('loggedOut', () => {
    const cases = [
      [
        'no logout overlapped',
        { remote: 0, running: 0, started: 0, succeeded: 0, unknown: 0 },
        { remote: 0, running: 0, started: 0, succeeded: 0, unknown: 0 },
        false,
      ],
      [
        'a logout started since',
        { remote: 0, running: 0, started: 0, succeeded: 0, unknown: 0 },
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 0 },
        true,
      ],
      [
        'a logout ran at the start',
        { remote: 0, running: 1, started: 1, succeeded: 0, unknown: 0 },
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 0 },
        true,
      ],
      [
        'a logout ended before the start',
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 0 },
        { remote: 0, running: 0, started: 1, succeeded: 0, unknown: 0 },
        false,
      ],
    ] as const

    for (const [name, started, current, expected] of cases)
      test(`returns ${expected} when ${name}`, () => {
        const result = machines.loggedOut({
          current: context({ logouts: { ended: 0, refused: 0, ...current } }),
          started: context({ logouts: { ended: 0, refused: 0, ...started } }),
        })

        expect(result).toBe(expected)
      })
  })

  describe('deferredSignIn', () => {
    const start = { everywhere: true, type: 'signOut.start' } as const
    const finish = { everywhere: true, type: 'signOut.finish' } as const
    const defer = { type: 'signIn.defer' } as const
    const refused = [{ refused: true, remote: 1 }]
    const running = [{ refused: false, remote: 1 }]
    const cases: readonly (readonly [
      name: string,
      events: readonly machines.session.Event[],
      starts: readonly { refused: boolean; remote: number }[],
      expected: ReturnType<typeof machines.deferredSignIn>,
    ])[] = [
      ['no sign-in that waits', [start, finish], [], undefined],
      ['a sign-out that still runs', [start, defer], [], undefined],
      [
        'a logout here that revoked nothing',
        [start, defer, finish],
        [],
        { revoked: false, settled: true },
      ],
      [
        'a logout here that succeeded after the sign-in',
        [start, defer, { type: 'logout.succeed' }, finish],
        [],
        { revoked: true, settled: true },
      ],
      [
        'a logout here that succeeded before the message of the sign-in',
        [start, { type: 'logout.succeed' }, defer, finish],
        [],
        { revoked: true, settled: true },
      ],
      [
        'a logout here that succeeded before the sign-out started',
        [
          start,
          { type: 'logout.succeed' },
          finish,
          { everywhere: false, type: 'signOut.start' },
          defer,
          { everywhere: false, type: 'signOut.finish' },
        ],
        [],
        { revoked: false, settled: true },
      ],
      [
        'a logout here that succeeded before a second sign-out ran',
        [
          start,
          { everywhere: false, type: 'signOut.start' },
          { type: 'logout.succeed' },
          finish,
          defer,
          { everywhere: false, type: 'signOut.finish' },
        ],
        [],
        { revoked: false, settled: true },
      ],
      [
        "another tab's logout that ended before the sign-in",
        [
          start,
          { type: 'logout.remote' },
          { type: 'logout.remote_end' },
          defer,
          finish,
        ],
        running,
        { revoked: false, settled: true },
      ],
      [
        "another tab's logout without an outcome",
        [start, defer, { type: 'logout.remote' }, finish],
        running,
        { revoked: true, settled: false },
      ],
      [
        "another tab's logout that ended",
        [
          start,
          defer,
          { type: 'logout.remote' },
          { type: 'logout.remote_end' },
          finish,
        ],
        running,
        { revoked: true, settled: true },
      ],
      [
        "another tab's logout that Tempo ID refused",
        [
          start,
          defer,
          { type: 'logout.remote' },
          { type: 'logout.remote_refuse' },
          finish,
        ],
        refused,
        { revoked: false, settled: true },
      ],
    ]

    for (const [name, events, starts, expected] of cases)
      test(`returns ${JSON.stringify(expected)} for ${name}`, () => {
        const actor = createActor(machines.session).start()
        for (const event of events) actor.send(event)

        const result = machines.deferredSignIn(actor.getSnapshot(), { starts })

        expect(result).toEqual(expected)
      })
  })

  describe('tallies', () => {
    const cases = [
      ['a start without an ID', { id: undefined, refused: false }, true],
      ['a start of a new logout', { id: 'a', refused: false }, true],
      [
        'a start of a logout that counted',
        { id: 'a', refused: false, seen: false },
        false,
      ],
      [
        'a start of a logout whose refusal counted',
        { id: 'a', refused: false, seen: true },
        false,
      ],
      [
        'a refusal of a logout that counted',
        { id: 'a', refused: true, seen: false },
        true,
      ],
      [
        'a refusal that counted already',
        { id: 'a', refused: true, seen: true },
        false,
      ],
      [
        'a refusal of a logout that did not count',
        { id: 'a', refused: true },
        false,
      ],
      ['a refusal without an ID', { id: undefined, refused: true }, false],
    ] as const

    for (const [name, options, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.tallies({ seen: undefined, ...options })

        expect(result).toBe(expected)
      })
  })

  describe('logout', () => {
    const cases = [
      [
        'a sign-out with everywhere',
        { everywhere: true, kept: false, signIns: 1 },
        true,
      ],
      [
        'a sign-out without everywhere',
        { everywhere: false, kept: false, signIns: 1 },
        false,
      ],
      [
        'a later sign-in here',
        { everywhere: true, kept: false, signIns: 2 },
        false,
      ],
      [
        "another user's sign-in in the store",
        { everywhere: true, kept: true, signIns: 1 },
        false,
      ],
    ] as const

    for (const [name, options, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.logout({ ...options, started: 1 })

        expect(result).toBe(expected)
      })
  })

  describe('adoptable', () => {
    const cases = [
      ['no change, and no sign-out', {}, true],
      ['a change during the read', { version: 1 }, false],
      [
        'a sign-out in progress',
        { signingOut: { everywhere: false, pending: 0, runs: 1 } },
        false,
      ],
    ] as const

    for (const [name, current, expected] of cases)
      test(`returns ${expected} after ${name}`, () => {
        const result = machines.adoptable({
          current: context(current),
          version: 0,
        })

        expect(result).toBe(expected)
      })
  })

  describe('reloadable', () => {
    const cases = [
      ['no change, and no sign-out', {}, true],
      ['a change during the read', { version: 2 }, false],
      [
        'a sign-out in progress that emptied no session yet',
        { signingOut: { everywhere: false, pending: 0, runs: 1 } },
        true,
      ],
      [
        'a sign-out in progress that emptied the session',
        {
          signedOut: 1,
          signingOut: { everywhere: false, pending: 0, runs: 1 },
        },
        false,
      ],
      [
        'a change that followed the sign-out in progress',
        {
          signedOut: 0,
          signingOut: { everywhere: false, pending: 0, runs: 1 },
        },
        true,
      ],
      ['a sign-out that ended', { signedOut: 1 }, true],
    ] as const

    for (const [name, current, expected] of cases)
      test(`returns ${expected} after ${name}`, () => {
        const result = machines.reloadable({
          current: context({ version: 1, ...current }),
          version: 1,
        })

        expect(result).toBe(expected)
      })
  })

  describe('arranged', () => {
    /** Returns an access key of `id` on `chainId`, with `lifetime`. */
    const entry = (
      id: string,
      chainId: number,
      lifetime?: number,
      account = '0x1',
    ) =>
      ({
        account,
        chainId,
        keyAuthorization: { keyId: id },
        ...(lifetime === undefined ? {} : { lifetime }),
      }) as never
    const account = { address: '0x1' } as never
    const held = Session.from({
      ...renewed,
      accessKeys: [entry('0xa', 1337)],
      account,
    })
    const refreshed = Session.from({
      ...renewed,
      accessKey: entry('0xa', 1337, 3600),
      accessToken: 'refreshed',
    })
    const signedIn = Session.from({ ...renewed, accessToken: 'signed-in' })
    const switched = Session.from({
      ...renewed,
      accessKey: entry('0xb', 42431),
      accessKeys: [entry('0xa', 1337)],
    })
    const cases = [
      [
        "keeps the held layout and account, with the stored tokens and entries, for another context's refresh on another chain",
        { chainId: 42431, current: held, stored: refreshed },
        {
          accessKey: undefined,
          accessKeys: ['1337:0xa:3600'],
          accessToken: 'refreshed',
          account: true,
        },
      ],
      [
        'takes a stored session without access keys as it is',
        { chainId: 1337, current: signedIn, stored: signedIn },
        {
          accessKey: undefined,
          accessKeys: [],
          accessToken: 'signed-in',
          account: false,
        },
      ],
      [
        "takes another user's session, and selects its access key on the chain",
        {
          chainId: 1337,
          current: held,
          stored: { ...switched, user: other.user },
        },
        {
          accessKey: '1337:0xa:',
          accessKeys: ['42431:0xb:'],
          accessToken: 'renewed',
          account: false,
        },
      ],
      [
        'takes the stored session as it is before the stored chain selection loads',
        { chainId: undefined, current: undefined, stored: switched },
        {
          accessKey: '42431:0xb:',
          accessKeys: ['1337:0xa:'],
          accessToken: 'renewed',
          account: false,
        },
      ],
      [
        "takes the stored layout where the held one holds another chain's access key as `accessKey`",
        {
          chainId: 42431,
          current: Session.from({
            ...switched,
            accessKey: entry('0xa', 1337),
            accessKeys: [entry('0xb', 42431)],
            account,
          }),
          stored: switched,
        },
        {
          accessKey: '42431:0xb:',
          accessKeys: ['1337:0xa:'],
          accessToken: 'renewed',
          account: false,
        },
      ],
      [
        'keeps the held account of a chain without an access key when the store authorizes a parked entry for another account',
        {
          chainId: 42431,
          current: held,
          stored: Session.from({
            ...refreshed,
            accessKey: entry('0xa', 1337, undefined, '0x2'),
          }),
        },
        {
          accessKey: undefined,
          accessKeys: ['1337:0xa:'],
          accessToken: 'refreshed',
          account: true,
        },
      ],
      [
        'drops the held account when the store authorizes its `accessKey` for another account',
        {
          chainId: 42431,
          current: Session.from({ ...switched, account }),
          stored: Session.from({
            ...switched,
            accessKey: entry('0xa', 1337),
            accessKeys: [entry('0xb', 42431, undefined, '0x2')],
            accessToken: 'refreshed',
          }),
        },
        {
          accessKey: '42431:0xb:',
          accessKeys: ['1337:0xa:'],
          accessToken: 'refreshed',
          account: false,
        },
      ],
    ] as const

    /** Returns the fields of `session` that the cases compare. */
    function fields(session: Session.Any | undefined) {
      const id = (entry: NonNullable<Session.Any['accessKey']>) =>
        `${entry.chainId}:${entry.keyAuthorization.keyId}:${entry.lifetime ?? ''}`
      return {
        accessKey: session?.accessKey ? id(session.accessKey) : undefined,
        accessKeys: (session?.accessKeys ?? []).map(id),
        accessToken: session?.accessToken,
        account: !!session?.account,
      }
    }

    for (const [name, options, expected] of cases)
      test(name, () => {
        const result = machines.arranged(options)

        expect(fields(result)).toEqual(expected)
      })
  })

  describe('empties', () => {
    const cases = [
      ['no session held', false, undefined, false],
      ['a session held', false, renewed, true],
      ['no session held, after a failed write', true, undefined, true],
      ['a session held, after a failed write', true, renewed, true],
    ] as const

    for (const [name, failed, current, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.empties({ current, failed })

        expect(result).toBe(expected)
      })
  })

  describe('replaces', () => {
    const cases = [
      ['later tokens of the same user', false, renewed, expired, true],
      ["another user's session", false, other, expired, true],
      ['an empty store', false, undefined, expired, true],
      ['earlier tokens of the same user', false, expired, renewed, false],
      [
        'later tokens of the same user, after a failed write',
        true,
        renewed,
        expired,
        true,
      ],
      [
        "another user's session, after a failed write",
        true,
        other,
        expired,
        false,
      ],
      ['an empty store, after a failed write', true, undefined, expired, false],
      [
        'a session where none is held, after a failed write',
        true,
        renewed,
        undefined,
        false,
      ],
    ] as const

    for (const [name, failed, stored, current, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.replaces({ current, failed, stored })

        expect(result).toBe(expected)
      })
  })

  describe('revokesReplaced', () => {
    const cases = [
      [
        "a sign-in's or a restore's new tokens",
        expired,
        renewed,
        false,
        'expired',
      ],
      ["another user's sign-in", expired, other, false, 'expired'],
      [
        'a result with the held refresh token',
        renewed,
        other,
        false,
        undefined,
      ],
      ['an update of the held tokens', expired, renewed, true, undefined],
      ['an empty result', expired, undefined, false, undefined],
      ['no held session', undefined, renewed, false, undefined],
    ] as const

    for (const [name, held, session, update, expected] of cases)
      test(`revokes ${expected ?? 'nothing'} for ${name}`, () => {
        const result = machines.revokesReplaced({ held, session, update })

        expect(result?.refreshToken).toBe(expected)
      })
  })

  describe('renews', () => {
    const cases = [
      [
        'an expired session and an empty store',
        undefined,
        expired,
        true,
        expired,
      ],
      [
        'an expired session and a stored session',
        renewed,
        expired,
        true,
        undefined,
      ],
      [
        'a session that holds and an empty store',
        undefined,
        renewed,
        false,
        undefined,
      ],
      ['no session held', undefined, undefined, false, undefined],
    ] as const

    for (const [name, stored, current, expired, expected] of cases)
      test(`returns ${expected ? 'the session' : 'undefined'} for ${name}`, () => {
        const result = machines.renews({ current, expired, stored })

        expect(result).toBe(expected)
      })
  })

  describe('keepsAccount', () => {
    const address = '0x00000000000000000000000000000000000000Aa'
    const base = { accessToken: 'A0', user: { id: 'a' } }
    const accessKey = { account: address.toLowerCase(), chainId: 1 }
    const cases = [
      ['a session without an account', base, 1, true],
      ['no session', undefined, 1, false],
      ['a session with an account', { ...base, account: {} }, 1, false],
      ['another access token', { ...base, accessToken: 'A1' }, 1, false],
      ['another selected chain', base, 2, false],
      ['the access key of the account', { ...base, accessKey }, 1, true],
      [
        'an access key on another chain',
        { ...base, accessKey: { ...accessKey, chainId: 2 } },
        1,
        false,
      ],
      [
        'an access key of another account',
        { ...base, accessKey: { ...accessKey, account: '0xbb' } },
        1,
        false,
      ],
    ] as const

    for (const [name, session, selected, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.keepsAccount({
          accessToken: 'A0',
          account: { address },
          chainId: 1,
          selected,
          session: session as never,
        })

        expect(result).toBe(expected)
      })
  })

  describe('rotated', () => {
    const cases = [
      ['later tokens of the same user', renewed, 1, 0, expired, 0, true],
      [
        'later tokens of the same user obtained before the refresh started',
        renewed,
        1,
        0,
        expired,
        2,
        false,
      ],
      [
        'later tokens of the same user obtained in the millisecond the refresh started',
        renewed,
        1,
        0,
        expired,
        1,
        false,
      ],
      [
        'later tokens of the same user whose access token expired',
        renewed,
        1,
        2,
        expired,
        1,
        false,
      ],
      [
        'later tokens of the same user of unknown lifetime',
        renewed,
        undefined,
        0,
        expired,
        1,
        false,
      ],
      [
        'later tokens of the same user received after the refresh started, from a request that started before it',
        Session.from({ ...renewed, expiresAt: 3, receivedAt: 2 }),
        2,
        0,
        expired,
        1,
        true,
      ],
      [
        'later tokens of the same user received before the refresh started, from a request that started before it',
        Session.from({ ...renewed, expiresAt: 3, receivedAt: 1 }),
        2,
        0,
        expired,
        1,
        false,
      ],
      ['the same tokens', expired, 0, 0, expired, 0, false],
      ["another user's session", other, 1, 0, expired, 1, false],
      [
        'no session when the refresh started, and tokens obtained after it started',
        renewed,
        1,
        0,
        undefined,
        0,
        true,
      ],
      [
        'no session when the refresh started, and tokens obtained before it started',
        renewed,
        1,
        0,
        undefined,
        1,
        false,
      ],
    ] as const

    for (const [
      name,
      current,
      lifetime,
      now,
      started,
      startedAt,
      expected,
    ] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.rotated({
          current,
          lifetime,
          now,
          started,
          startedAt,
        })

        expect(result).toBe(expected)
      })
  })

  describe('replaced', () => {
    const cases = [
      [
        'tokens received after the refused request read its token',
        Session.from({ ...renewed, expiresAt: 3, receivedAt: 2 }),
        undefined,
        0,
        1,
        true,
      ],
      [
        'tokens received in the millisecond the refused request read its token',
        Session.from({ ...renewed, expiresAt: 3, receivedAt: 1 }),
        undefined,
        0,
        1,
        false,
      ],
      [
        'tokens received before the refused request read its token',
        Session.from({ ...renewed, expiresAt: 3, receivedAt: 1 }),
        undefined,
        0,
        2,
        false,
      ],
      [
        'tokens whose receipt the lifetime names, after the refused request read its token',
        renewed,
        1,
        0,
        0,
        true,
      ],
      [
        'tokens whose receipt the lifetime names, in the millisecond the refused request read its token',
        renewed,
        1,
        0,
        1,
        false,
      ],
      ['tokens of unknown receipt', renewed, undefined, 0, 0, false],
      [
        'the refused access token',
        Session.from({ ...renewed, accessToken: 'expired', receivedAt: 2 }),
        undefined,
        0,
        1,
        false,
      ],
      [
        'tokens whose access token expired',
        Session.from({ ...renewed, expiresAt: 3, receivedAt: 2 }),
        undefined,
        3,
        1,
        false,
      ],
    ] as const

    for (const [name, current, lifetime, now, requestedAt, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.replaced({
          current,
          lifetime,
          now,
          refusedToken: 'expired',
          requestedAt,
        })

        expect(result).toBe(expected)
      })
  })

  test('tracks no user at a refusal, so a refusal without an end, such as a failed save, keeps no user out', () => {
    const actor = createActor(machines.session).start()

    actor.send({ session: renewed, type: 'set' })
    actor.send({ type: 'change.refuse' })
    const refused = actor.getSnapshot().context.refusing
    actor.send({ type: 'refusal.start', userId: 'user_1' })
    const started = actor.getSnapshot().context.refusing
    actor.send({ type: 'refusal.end', userId: 'user_1' })

    expect({
      ended: actor.getSnapshot().context.refusing,
      refused,
      started,
    }).toMatchInlineSnapshot(`
      {
        "ended": [],
        "refused": [],
        "started": [
          "user_1",
        ],
      }
    `)
  })

  test('keeps the user of overlapping refusal ends until the last end', () => {
    const actor = createActor(machines.session).start()

    actor.send({ type: 'refusal.start', userId: 'user_1' })
    actor.send({ type: 'refusal.start', userId: 'user_1' })
    actor.send({ type: 'refusal.end', userId: 'user_1' })
    const first = actor.getSnapshot().context.refusing
    actor.send({ type: 'refusal.end', userId: 'user_1' })

    expect({
      first,
      last: actor.getSnapshot().context.refusing,
    }).toMatchInlineSnapshot(`
      {
        "first": [
          "user_1",
        ],
        "last": [],
      }
    `)
  })

  describe('replayStart', () => {
    const from = '0xdigest'
    const cases = [
      ['no rotation', undefined, true, undefined],
      [
        'a rotation of an earlier version, without a start',
        { at: 0, from },
        true,
        undefined,
      ],
      [
        'a completed rotation',
        { at: 0, from, to: 'refresh-token-1' },
        true,
        undefined,
      ],
      [
        'a start within the window, on one clock',
        { at: 0, from, sentAt: 10_000 },
        true,
        10_000,
      ],
      [
        'a start past the window, on one clock',
        { at: 0, from, sentAt: 9_000 },
        true,
        undefined,
      ],
      [
        "a start that another host's clock, behind this one, ages past the window",
        { at: 0, from, sentAt: 9_000 },
        false,
        10_000,
      ],
      [
        "a start past the window by more than another host's clock can run behind",
        { at: 0, from, sentAt: 8_000 },
        false,
        undefined,
      ],
      [
        "a start that another host's clock, ahead of this one, sets after the read",
        { at: 0, from, sentAt: 90_000 },
        false,
        30_000,
      ],
      [
        'a non-finite start',
        { at: 0, from, sentAt: Number.NaN },
        false,
        undefined,
      ],
    ] as const

    for (const [name, entry, shared, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.replayStart({ entry, now: 30_000, shared })

        expect(result).toBe(expected)
      })
  })

  describe('endsOnReload', () => {
    const cases = [
      ["another context's sign-out", renewed, undefined, undefined, true],
      [
        'an expired session kept for its renewal',
        expired,
        expired,
        undefined,
        false,
      ],
      ['a session that the reload keeps', renewed, undefined, renewed, false],
      ['no session held', undefined, undefined, undefined, false],
    ] as const

    for (const [name, current, renewing, session, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.endsOnReload({ current, renewing, session })

        expect(result).toBe(expected)
      })
  })

  describe('refusing', () => {
    const cases = [
      ['the ended user', ['user_1'], renewed, true],
      ["a successor of the ended user's session", ['user_1'], expired, true],
      ['after the end of the refusal', [], renewed, false],
      ["another user's session", ['user_1'], other, false],
      ['an empty store', ['user_1'], undefined, false],
    ] as const

    for (const [name, refusing, stored, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.refusing({
          context: context({ refusing }),
          stored,
        })

        expect(result).toBe(expected)
      })
  })

  describe('signsIn', () => {
    const cases = [
      ['no session held', undefined, renewed, true],
      ["another user's session", other, renewed, true],
      ['the same user', expired, renewed, false],
      ['no adopted session', renewed, undefined, false],
    ] as const

    for (const [name, current, session, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.signsIn({ current, session })

        expect(result).toBe(expected)
      })
  })

  describe('signOutHooks', () => {
    const cases = [
      ['no session and no sign-in', {}, false],
      ['a held session', { current: true }, true],
      ['a shown session', { shown: true }, true],
      ['a sign-in in progress', { signingIn: true }, true],
    ] as const

    for (const [name, options, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.signOutHooks({
          current: false,
          shown: false,
          signingIn: false,
          ...options,
        })

        expect(result).toBe(expected)
      })
  })

  describe('signsOut', () => {
    const cases = [
      ['no sign-out', { signOut: false, stored: renewed }, false],
      ['a sign-out that emptied the store', { signOut: true }, true],
      [
        'a sign-out that the store does not show',
        { signOut: true, stored: renewed },
        false,
      ],
      [
        'a sign-out with everywhere on a local store, before its logout ended',
        {
          at: 2,
          everywhere: true,
          local: true,
          signedIn: 1,
          signOut: true,
          stored: renewed,
        },
        false,
      ],
      [
        "the end of another tab's logout with an empty store",
        { logout: true, signOut: false },
        false,
      ],
      [
        "the end of another tab's logout on a shared store",
        { logout: true, signOut: false, stored: renewed },
        false,
      ],
      [
        "the end of another tab's logout on a local store, after the sign-in and before a refresh",
        {
          at: 2,
          local: true,
          logout: true,
          signedIn: 1,
          signOut: false,
          stored: renewed,
        },
        true,
      ],
      [
        "the end of another tab's logout on a local store, before a later sign-in",
        {
          at: 1,
          local: true,
          logout: true,
          signedIn: 2,
          signOut: false,
          stored: renewed,
        },
        false,
      ],
      [
        "the end of another tab's logout on a local store, from a message without a time",
        {
          local: true,
          logout: true,
          signedIn: 2,
          signOut: false,
          stored: renewed,
        },
        true,
      ],
      [
        "the end of another tab's logout on a local store, through the store's connect, before a later sign-in of the sender",
        {
          at: 2,
          connected: true,
          local: true,
          logout: true,
          signedIn: 0,
          signOut: false,
          stored: renewed,
        },
        false,
      ],
      [
        'a sign-out without everywhere on a local store',
        { at: 2, local: true, signedIn: 1, signOut: true, stored: renewed },
        false,
      ],
      [
        "a sign-out without everywhere on a local store that holds no session, such as during this tab's sign-in",
        { at: 2, connects: true, local: true, signedIn: 1, signOut: true },
        false,
      ],
      [
        "a sign-out without everywhere on a local store that holds no session, through the store's connect",
        {
          at: 2,
          connected: true,
          connects: true,
          local: true,
          signedIn: 1,
          signOut: true,
        },
        true,
      ],
      [
        'a sign-out without everywhere on a local store without connect that holds no session, such as from an instance in the same page',
        { at: 2, local: true, signedIn: 1, signOut: true },
        true,
      ],
      [
        'a sign-out with everywhere on a local store that holds no session',
        { at: 2, everywhere: true, local: true, signedIn: 1, signOut: true },
        true,
      ],
    ] as const

    for (const [name, options, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.signsOut({
          at: undefined,
          connected: undefined,
          connects: undefined,
          everywhere: undefined,
          local: undefined,
          logout: undefined,
          signedIn: 0,
          stored: undefined,
          ...options,
        })

        expect(result).toBe(expected)
      })
  })

  describe('storedGrant', () => {
    const cases = [
      ['same identifier', 'a', 'a', false, false],
      ['same identifier on another chain', 'a', 'a', true, false],
      ['new identifier for the same account', 'a', 'b', false, true],
      ['first identified grant', undefined, 'a', false, true],
      ['legacy refresh', undefined, undefined, false, false],
      ['legacy account switch', undefined, undefined, true, true],
      ['refresh from an older writer', 'a', undefined, false, false],
      ['account switch from an older writer', 'a', undefined, true, true],
    ] as const

    for (const [name, previous, id, switched, adopted] of cases)
      test(name, () => {
        const grant = machines.storedGrant(
          { grant: { id: previous, source: 'local', version: 1 }, version: 1 },
          id,
          switched,
        )

        expect(grant.id === id).toMatchInlineSnapshot(`true`)
        if (adopted) {
          expect(grant.source).toMatchInlineSnapshot(`"adopted"`)
          expect(grant.version).toMatchInlineSnapshot(`2`)
        } else {
          expect(grant.source).toMatchInlineSnapshot(`"local"`)
          expect(grant.version).toMatchInlineSnapshot(`1`)
        }
      })
  })

  describe('localGrant and granted', () => {
    const cases = [
      ['unchanged local grant', 'local', 1],
      ['new local grant', 'local', 2],
      ['unchanged adopted grant', 'adopted', 1],
      ['new adopted grant', 'adopted', 2],
    ] as const

    for (const [name, source, version] of cases)
      test(name, () => {
        const actor = createActor(machines.session).start()
        actor.send({
          grant: { id: 'first', source, version: 1 },
          session: renewed,
          type: 'set',
        })
        const started = actor.getSnapshot()
        actor.send({
          grant: { id: version === 1 ? 'first' : 'second', source, version },
          session: renewed,
          type: 'set',
        })
        const snapshot = actor.getSnapshot()
        const local = machines.localGrant(snapshot)
        const completion = machines.granted(snapshot, started)

        if (source === 'local') expect(local).toMatchInlineSnapshot(`true`)
        else expect(local).toMatchInlineSnapshot(`false`)
        if (version === 1) expect(completion).toMatchInlineSnapshot(`undefined`)
        else if (source === 'local')
          expect(completion).toMatchInlineSnapshot(`"local"`)
        else expect(completion).toMatchInlineSnapshot(`"adopted"`)
      })
  })

  test('updated returns whether the last change kept the grant before it', () => {
    const first = { id: 'first', source: 'local', version: 1 } as const
    const second = { id: 'second', source: 'local', version: 2 } as const
    const unnamed = { ...first, id: undefined }
    const refresh = { session: renewed, type: 'set', update: true } as const
    const adopt = { session: renewed, signIn: false, type: 'adopt' } as const
    const adopted = [
      { grant: unnamed, session: renewed, type: 'set' },
      adopt,
    ] as const satisfies readonly machines.session.Event[]
    const cases = {
      'a sign-in': [first, { grant: second, session: renewed, type: 'set' }],
      'a sign-out': [first, { type: 'signOut' }],
      'a token refresh': [first, refresh],
      'a token refresh of a record without an identifier': [unnamed, refresh],
      "another tab's save without an identifier": [unnamed, adopt],
      "another tab's sign-in": [
        first,
        { ...adopt, grantId: 'second', signIn: true },
      ],
      "another tab's token refresh": [first, { ...adopt, grantId: 'first' }],
      'the restore of an earlier grant': [
        second,
        { grant: first, session: renewed, type: 'set' },
      ],
    } as const satisfies Record<
      string,
      readonly [machines.session.Context['grant'], machines.session.Event]
    >

    const updated = Object.entries(cases).map(([name, [grant, event]]) => {
      const actor = createActor(machines.session).start()
      actor.send({ grant, session: renewed, type: 'set' })
      const before = actor.getSnapshot().context.grant
      actor.send(event)
      return [name, machines.updated(actor.getSnapshot(), before)]
    })

    // A refresh here keeps the grant of an adopted record without an identifier too.
    const actor = createActor(machines.session).start()
    for (const event of adopted) actor.send(event)
    const { grant } = actor.getSnapshot().context
    actor.send(refresh)

    expect(machines.updated(actor.getSnapshot(), grant)).toMatchInlineSnapshot(
      `true`,
    )
    expect(Object.fromEntries(updated)).toMatchInlineSnapshot(`
      {
        "a sign-in": false,
        "a sign-out": false,
        "a token refresh": true,
        "a token refresh of a record without an identifier": true,
        "another tab's save without an identifier": false,
        "another tab's sign-in": false,
        "another tab's token refresh": true,
        "the restore of an earlier grant": false,
      }
    `)
  })

  describe('switches', () => {
    const cases = [
      ["another user's session", other, renewed, true],
      ['the same user', expired, renewed, false],
      ['an empty store', undefined, renewed, false],
      ['no session held', other, undefined, false],
    ] as const

    for (const [name, stored, current, expected] of cases)
      test(`returns ${expected} for ${name}`, () => {
        const result = machines.switches({ current, stored })

        expect(result).toBe(expected)
      })
  })

  /** Returns the machine's initial context, with `values` in place of its own. */
  function context(
    values: Partial<machines.session.Context> = {},
  ): machines.session.Context {
    return {
      ...createActor(machines.session).getSnapshot().context,
      ...values,
    }
  }

  /** The ID of each authorization that a sign-out overtook in the traversal. */
  const overtaken = Symbol('overtaken')

  /**
   * The events of each type that the instance sends from a snapshot. A `Record` of every event type,
   * so a new event fails the type check until the traversal sends it. An authorization ends only
   * after it starts, and at most two overlap, so the traversal is finite.
   */
  const events: {
    [type in machines.session.Event['type']]: (
      snapshot: machines.session.Snapshot,
    ) => readonly Extract<machines.session.Event, { type: type }>[]
  } = {
    adopt: () => [
      { session: renewed, signIn: true, type: 'adopt' },
      { session: undefined, signIn: false, type: 'adopt' },
      { renewing: expired, session: undefined, signIn: false, type: 'adopt' },
    ],
    // An authorization that a sign-out overtook ends as such.
    'authorize.end': (snapshot) => {
      const { authorizations, standing } = snapshot.context
      return [
        ...(standing.length > 0 ? [{ type: 'authorize.end' } as const] : []),
        ...(authorizations > standing.length
          ? [{ id: overtaken, type: 'authorize.end' } as const]
          : []),
      ]
    },
    'authorize.start': (snapshot) =>
      snapshot.context.authorizations < 2 ? [{ type: 'authorize.start' }] : [],
    'change.commit': () => [{ type: 'change.commit' }],
    'change.refuse': () => [{ type: 'change.refuse' }],
    // A callback runs only inside an authorization, and ends only after it starts.
    'delegate.end': (snapshot) =>
      snapshot.context.delegations > 0 ? [{ type: 'delegate.end' }] : [],
    'delegate.start': (snapshot) =>
      snapshot.context.delegations < snapshot.context.authorizations
        ? [{ type: 'delegate.start' }]
        : [],
    // An exclusive lock run ends only after it starts.
    'exclusive.end': (snapshot) =>
      snapshot.context.exclusives > 0 ? [{ type: 'exclusive.end' }] : [],
    // Exclusive runs overlap sign-in hooks while signed in without authorizations or sign-outs.
    'exclusive.start': (snapshot) =>
      !snapshot.matches('signedIn') ||
      snapshot.context.authorizations > 0 ||
      snapshot.context.exclusives > 0 ||
      snapshot.context.signingOut
        ? []
        : [{ type: 'exclusive.start' }],
    hydrate: () => [
      { expired: true, session: expired, type: 'hydrate' },
      { expired: false, session: renewed, type: 'hydrate' },
      { expired: false, session: undefined, type: 'hydrate' },
    ],
    // A subscription defers only while an unloaded read is in flight.
    'hydrate.defer': (snapshot) =>
      !snapshot.context.loaded &&
      snapshot.context.reads > 0 &&
      !snapshot.context.deferred
        ? [{ type: 'hydrate.defer' }]
        : [],
    'lapsed.checked': () => [{ type: 'lapsed.checked' }],
    // A subscription's load marks only a session that it read before any other load.
    'lapsed.loaded': (snapshot) =>
      !snapshot.context.loaded && snapshot.context.session
        ? [{ type: 'lapsed.loaded' }]
        : [],
    load: () => [{ type: 'load' }],
    'logout.remote': () => [{ type: 'logout.remote' }],
    'logout.remote_end': () => [{ type: 'logout.remote_end' }],
    'logout.remote_refuse': () => [{ type: 'logout.remote_refuse' }],
    // A logout succeeds only while its run is in progress.
    'logout.succeed': (snapshot) =>
      snapshot.context.logouts.running > 0 ? [{ type: 'logout.succeed' }] : [],
    // A logout in a run can have an unknown outcome, and an overtaken sign-in's starts after a
    // sign-out, in any state.
    'logout.unknown': () => [{ type: 'logout.unknown' }],
    // An authorization's `before` ends only after it starts, with a refusal or once its
    // authorization started.
    'preflight.end': (snapshot) =>
      snapshot.context.preflights > 0 ? [{ type: 'preflight.end' }] : [],
    'preflight.start': (snapshot) =>
      snapshot.context.preflights === 0 ? [{ type: 'preflight.start' }] : [],
    // A read ends only after it starts.
    'read.end': (snapshot) =>
      snapshot.context.reads > 0 ? [{ type: 'read.end' }] : [],
    // Reads affect transitions only before `load`, and at most one is explored in the graph.
    'read.start': (snapshot) =>
      !snapshot.context.loaded && snapshot.context.reads < 1
        ? [{ type: 'read.start' }]
        : [],
    // A refusal's end follows only its refusal.
    'refusal.end': (snapshot) =>
      snapshot.context.refusing.map((userId) => ({
        type: 'refusal.end' as const,
        userId,
      })),
    // The end of a refusal starts after a refusal empties a loaded session, one at a time.
    'refusal.start': (snapshot) =>
      snapshot.context.authorizations > 0 ||
      !snapshot.context.loaded ||
      snapshot.context.refusing.length > 0 ||
      snapshot.context.session
        ? []
        : [{ type: 'refusal.start', userId: 'user_1' }],
    'renewing.move': () => [{ chainId: 4217, type: 'renewing.move' }],
    save: () => [{ type: 'save' }],
    set: () => [
      { session: renewed, signIn: true, type: 'set' },
      { session: undefined, type: 'set' },
      { renewing: expired, session: undefined, type: 'set' },
    ],
    // Another context's sign-in waits only for a sign-out here, which any status can hold. The graph
    // explores it after the first run emptied a loaded instance, so the graph stays small.
    'signIn.defer': (snapshot) => {
      const { arrival, signingOut, version } = snapshot.context
      return signingOut?.pending === 0 &&
        signingOut.runs === 1 &&
        !arrival &&
        version === 1 &&
        snapshot.matches('signedOut')
        ? [{ type: 'signIn.defer' }]
        : []
    },
    // The runner ends the wait only of a sign-in that waits.
    'signIn.settle': (snapshot) =>
      snapshot.context.arrival ? [{ type: 'signIn.settle' }] : [],
    // A sign-in hook run ends only after it starts.
    'signInHooks.end': (snapshot) =>
      snapshot.context.signInHooks > 0 ? [{ type: 'signInHooks.end' }] : [],
    // Sign-in hooks run while signed in without authorizations or sign-outs, one at a time in the graph.
    'signInHooks.start': (snapshot) =>
      !snapshot.matches('signedIn') ||
      snapshot.context.authorizations > 0 ||
      snapshot.context.signInHooks > 0 ||
      snapshot.context.signingOut
        ? []
        : [{ type: 'signInHooks.start' }],
    // A run empties the session once, after it starts.
    signOut: (snapshot) =>
      (snapshot.context.signingOut?.pending ?? 0) > 0
        ? [{ type: 'signOut' } as const]
        : [],
    'signOut.empty': () => [{ type: 'signOut.empty' }],
    // A run ends only after it starts. A run with `everywhere` counts a logout in progress.
    'signOut.finish': (snapshot) => {
      const { logouts, signingOut } = snapshot.context
      if (!signingOut) return []
      return [
        ...(logouts.running > 0
          ? [{ everywhere: true, type: 'signOut.finish' } as const]
          : []),
        ...(signingOut.runs > logouts.running
          ? [{ everywhere: false, type: 'signOut.finish' } as const]
          : []),
      ]
    },
    // The runner sends a join only when the `joins` guard accepts it.
    'signOut.join': (snapshot) =>
      [
        { everywhere: false, type: 'signOut.join' } as const,
        { everywhere: true, type: 'signOut.join' } as const,
      ].filter((event) => snapshot.can(event)),
    'signOut.reject': () => [{ type: 'signOut.reject' }],
    'signOut.remote': () => [
      { marked: false, type: 'signOut.remote' },
      { marked: true, type: 'signOut.remote' },
    ],
    // The runner sends it only while a sign-out of this instance runs.
    'signOut.interrupt': (snapshot) =>
      snapshot.context.signingOut ? [{ type: 'signOut.interrupt' }] : [],
    // At most two runs overlap, so the traversal is finite.
    'signOut.start': (snapshot) =>
      (snapshot.context.signingOut?.runs ?? 0) < 2
        ? [
            { everywhere: false, type: 'signOut.start' },
            { everywhere: true, type: 'signOut.start' },
          ]
        : [],
  }

  /**
   * The event of the timer of `signedIn`, which XState sends at the expiry of the session's access
   * keys. The runner sends no such event.
   */
  const expiry = {
    type: 'xstate.after.expiry.session.signedIn',
  } as unknown as machines.session.Event

  /**
   * The traversal of the machine's graph. The counters of the race guard grow at each change, so a
   * snapshot's key holds only the values that select the status and the session to show, the
   * bounded sign-out values, and whether a change followed the last sign-out, which a join reads.
   */
  const traversal = {
    events: (
      snapshot: machines.session.Snapshot,
    ): readonly machines.session.Event[] => {
      // While an authorization that a sign-out overtook runs, the traversal explores only the
      // events that end it or change the status, so the graph stays small.
      if (snapshot.context.authorizations > snapshot.context.standing.length)
        return [
          ...events['authorize.end'](snapshot),
          ...events['authorize.start'](snapshot),
          ...events.set(snapshot),
          ...events['signOut.remote'](snapshot),
        ]
      // During an authorization's `before`, which changes no value of `select`, the traversal
      // explores only its end and its authorization's start, so the graph stays finite and small.
      // While another context's sign-in waits, it explores only the events that end the wait.
      return snapshot.context.preflights > 0
        ? [
            ...events['authorize.start'](snapshot),
            ...events['preflight.end'](snapshot),
          ]
        : snapshot.context.arrival
          ? [
              ...events['signIn.settle'](snapshot),
              ...events['signOut.finish'](snapshot),
              ...events['signOut.start'](snapshot),
            ]
          : [
              ...events.adopt(snapshot),
              ...events['signIn.defer'](snapshot),
              ...events['authorize.end'](snapshot),
              ...events['authorize.start'](snapshot),
              ...events['change.commit'](snapshot),
              ...events['change.refuse'](snapshot),
              ...events['delegate.end'](snapshot),
              ...events['delegate.start'](snapshot),
              ...events['exclusive.end'](snapshot),
              ...events['exclusive.start'](snapshot),
              ...events.hydrate(snapshot),
              ...events['hydrate.defer'](snapshot),
              ...events['lapsed.checked'](snapshot),
              ...events['lapsed.loaded'](snapshot),
              ...events.load(snapshot),
              ...events['logout.remote'](snapshot),
              ...events['logout.remote_end'](snapshot),
              ...events['logout.remote_refuse'](snapshot),
              ...events['logout.succeed'](snapshot),
              ...events['logout.unknown'](snapshot),
              ...events['preflight.end'](snapshot),
              ...events['preflight.start'](snapshot),
              ...events['read.end'](snapshot),
              ...events['read.start'](snapshot),
              ...events['refusal.end'](snapshot),
              ...events['refusal.start'](snapshot),
              ...events['renewing.move'](snapshot),
              ...events.save(snapshot),
              ...events.set(snapshot),
              ...events['signInHooks.end'](snapshot),
              ...events['signInHooks.start'](snapshot),
              ...events.signOut(snapshot),
              ...events['signOut.empty'](snapshot),
              ...events['signOut.finish'](snapshot),
              ...events['signOut.interrupt'](snapshot),
              ...events['signOut.join'](snapshot),
              ...events['signOut.reject'](snapshot),
              ...events['signOut.remote'](snapshot),
              ...events['signOut.start'](snapshot),
              ...(snapshot.matches('signedIn') ? [expiry] : []),
            ]
    },
    serializeState: (snapshot: machines.session.Snapshot) => {
      const {
        arrival,
        authorizations,
        checked,
        deferred,
        delegations,
        exclusives,
        expired,
        loaded,
        logouts,
        marked,
        preflights,
        reads,
        refusing,
        renewing,
        session,
        signedOut,
        signInHooks,
        signingOut,
        standing,
        standingDelegations,
        version,
      } = snapshot.context
      return JSON.stringify([
        snapshot.value,
        arrival !== undefined,
        authorizations,
        checked === version,
        deferred,
        delegations,
        snapshot.matches('signedIn') && authorizations === 0 && !signingOut
          ? exclusives > 0
          : false,
        session !== undefined && session === expired,
        loaded,
        logouts.running,
        marked,
        preflights,
        !loaded ? reads : 0,
        refusing.length > 0,
        renewing?.refreshToken,
        session?.refreshToken,
        signedOut === version,
        snapshot.matches('signedIn') && authorizations === 0 && !signingOut
          ? signInHooks > 0
          : false,
        signingOut,
        standing.length,
        standingDelegations.length,
      ])
    },
  }
})

describe('create', () => {
  test('lets a callback of an authorization read the session without waiting for an authorization that a sign-out overtook', async () => {
    const instance = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store: Store.memory(),
    })
    await instance.change().commit(
      Session.from({
        accessToken: 'a',
        expiresAt: Date.now() + 60_000,
        refreshToken: 'r',
        user: { email: 'user@example.org', id: 'user_1' },
      }),
    )
    const answer = Promise.withResolvers<void>()
    const overtaken = instance.authorize(() => answer.promise)
    await instance.signOut()
    const reads: string[] = []

    // The callback reads the session, as a function `reauthorize` reads the access token.
    const later = instance.authorize(() =>
      instance.delegate(async () => {
        await instance.idle()
        reads.push('read')
      }),
    )
    await expect.poll(() => reads).toEqual(['read'])
    answer.resolve()
    await Promise.all([later, overtaken])

    expect(reads).toMatchInlineSnapshot(`
      [
        "read",
      ]
    `)
  })

  test('counts no authorization after a status listener signs out as it starts, during a sign-out, so a later one shows pending', async () => {
    const revoked = Promise.withResolvers<void>()
    const instance = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => revoked.promise,
      store: Store.memory(),
    })
    await instance.change().commit(
      Session.from({
        accessToken: 'a',
        expiresAt: Date.now() + 60_000,
        refreshToken: 'r',
        user: { email: 'user@example.org', id: 'user_1' },
      }),
    )
    const signingOut = instance.signOut()
    await expect.poll(() => instance.status.get().status).toBe('signedOut')
    const unsubscribe = instance.status.subscribe(({ status }) => {
      if (status !== 'pending') return
      unsubscribe()
      void instance.signOut()
    })

    // The listener's sign-out joins the one in progress as the authorization starts.
    const overtaken = await instance.authorize((run) =>
      Promise.resolve(run.overtaken()),
    )
    revoked.resolve()
    await signingOut
    const gate = Promise.withResolvers<void>()
    const later = instance.authorize(() => gate.promise)
    const { status } = instance.status.get()
    gate.resolve()
    await later

    expect({ overtaken, status }).toMatchInlineSnapshot(`
      {
        "overtaken": true,
        "status": "pending",
      }
    `)
    expect(instance.status.get().status).toMatchInlineSnapshot(`"signedOut"`)
  })

  for (const cause of [
    'digest read failure',
    ...(globalThis.navigator?.locks ? [] : ['missing shared lock']),
    'reload',
  ] as const)
    test(`skips erased grant cleanup after a ${cause}`, async () => {
      const name = 'tempo-id:session'
      const backing = Store.memory()
      const store =
        cause === 'missing shared lock'
          ? Store.from({ ...backing, lock: undefined })
          : backing
      const effects: string[] = []
      const tab = create({
        chainId: () => 42431,
        enabled: true,
        name,
        signOut(session) {
          if (session) effects.push('revoke')
          return Promise.resolve()
        },
        store: Store.from({
          ...store,
          async getItem(key) {
            if (cause === 'digest read failure' && key === `${name}:revoked`)
              throw new Error('Unavailable digests')
            return store.getItem(key)
          },
        }),
      })
      await tab.change({ signIn: true }).commit(
        Session.from({
          accessToken: 'access',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh',
          user: { email: 'tempo-id-test@example.org', id: 'user_1' },
        }),
      )

      if (cause === 'reload') {
        await store.removeItem(name)
        await tab.reload()
      } else {
        if (cause !== 'digest read failure') await store.removeItem(name)
        const other = create({
          chainId: () => 42431,
          enabled: true,
          name,
          async signOut(session, options) {
            if (session) await options?.onRevoked?.()
          },
          store,
        })
        await other.signOut()
      }
      await expect.poll(() => tab.get()).toBeUndefined()
      await tab.exclusive(() => Promise.resolve())

      expect(effects).toMatchInlineSnapshot(`[]`)
    })

  test("revokes a sign-in's refresh token that another user's disconnection erases, and sends it again at the next sign-out when the store refuses the unanswered entry", async () => {
    const name = 'tempo-id:session'
    const store = Store.memory()
    const sent: string[] = []
    const tab = create({
      chainId: () => 42431,
      enabled: true,
      name,
      signOut(session, options) {
        if (session) {
          sent.push(`own ${session.refreshToken}`)
          return Promise.reject(new Error('No response'))
        }
        for (const entry of options?.pending ?? [])
          sent.push(`pending ${entry.refreshToken}`)
        return Promise.resolve()
      },
      store: Store.from({
        ...store,
        async setItem(key, value, options) {
          if (key === `${name}:unanswered`) throw new Error('Quota exceeded')
          await store.setItem(key, value, options)
        },
      }),
    })
    await tab.change({ signIn: true }).commit(
      Session.from({
        accessToken: 'access',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh',
        user: { email: 'tempo-id-test@example.org', id: 'user_1' },
      }),
    )

    // The disconnection revoked only its own user's tokens, and its sign-out never read the sign-in.
    await store.removeItem(name)
    const other = create({
      chainId: () => 42431,
      enabled: true,
      name,
      signOut: () => Promise.resolve(),
      store,
    })
    await other.signOut({ revoked: 'another' })
    await expect.poll(() => tab.get()).toBeUndefined()
    await tab.exclusive(() => Promise.resolve())
    await tab.signOut().catch(() => undefined)

    expect(sent).toMatchInlineSnapshot(`
      [
        "own refresh",
        "pending refresh",
      ]
    `)
  })

  test('recognizes only a later sign-in after a failed session handoff', async () => {
    const name = 'tempo-id:session'
    const backing = Store.memory()
    const options = {
      chainId: () => 42431,
      enabled: true,
      name,
      signOut: () => Promise.resolve(),
      store: backing,
    }
    const failure = Promise.withResolvers<void>()
    const reader = create({
      ...options,
      store: Store.from({
        getItem: (key) => backing.getItem(key),
        removeItem: (key) => backing.removeItem(key),
        async setItem(key, value) {
          const record = value as {
            state?: { session?: { accessToken?: string } }
          }
          if (key === name && record.state?.session?.accessToken === 'other')
            await failure.promise
          await backing.setItem(key, value)
        },
      }),
    })
    const writer = create(options)
    const issued = Date.now()
    const session = (token: string, index: number) =>
      Session.from({
        accessToken: token,
        expiresAt: issued + 60000 + index,
        receivedAt: issued + index,
        refreshToken: token,
        user: { email: 'user@example.org', id: 'user_1' },
      })
    await reader.load()
    await writer.change().commit(session('other', 2))
    await reader.change().commit(session('held', 1))
    await expect.poll(() => reader.get()?.accessToken).toBe('other')
    const started = reader.actor!.getSnapshot()

    failure.reject(new Error('store unavailable'))
    await expect.poll(() => reader.get()?.accessToken).toBe('held')
    const rolledBack = machines.granted(reader.actor!.getSnapshot(), started)
    await reader.change().commit(session('next', 3))
    const completed = machines.granted(reader.actor!.getSnapshot(), started)

    expect(completed).toMatchInlineSnapshot(`"local"`)
    expect(rolledBack).toMatchInlineSnapshot(`undefined`)
  })

  test('reads the store again at a load after a failed preload with `retry`', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    // A directory at the store's path fails each read, until the directory goes.
    const path = Path.join(directory, 'store.json')
    await Fs.mkdir(path)
    const instance = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store: Store.file(path),
    })

    await instance.preload({ retry: true })
    await Fs.rmdir(path)
    const loaded = await instance.load().then(
      (session) => ({ session }),
      (error: Error) => ({ error: (error as { code?: string }).code }),
    )

    expect(loaded).toMatchInlineSnapshot(`
      {
        "session": undefined,
      }
    `)
  })

  test('clears the signed-out mark at a sign-in of an instance without a session machine', async () => {
    const session = Session.from({
      accessToken: 'a',
      expiresAt: 1,
      refreshToken: 'r',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 42431,
      enabled: false,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
    })

    await instance.signOut()
    const signedOut = await instance.signedOut()
    await instance.change().commit(session)
    const signedIn = await instance.signedOut()

    expect({ signedIn, signedOut }).toMatchInlineSnapshot(`
      {
        "signedIn": false,
        "signedOut": true,
      }
    `)
  })

  test('runs `onSaved` once the store holds the session, and before the sign-in hooks, which can wait for another instance that reads it, also when it throws', async () => {
    const store = Store.memory()
    const calls: string[] = []
    const session = Session.from({
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    let settle = () => {}
    const saved = new Promise<void>((resolve) => {
      settle = resolve
    })
    const options = {
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store: Store.from({ ...store, connect: undefined }),
    }
    const other = create(options)
    await other.load()
    const instance = create({
      ...options,
      async onSignIn() {
        await saved
        calls.push(`hook: ${(await other.reload())?.refreshToken}`)
      },
    })

    await instance
      .change({
        onSaved() {
          calls.push('saved')
          settle()
          throw new Error('onSaved')
        },
      })
      .commit(session)

    expect(calls).toMatchInlineSnapshot(`
      [
        "saved",
        "hook: refresh-1",
      ]
    `)
  })

  test('keeps the committed tokens when `onSet` throws synchronously', async () => {
    const store = Store.memory()
    const session = Session.from({
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store,
    })

    const result = await instance
      .change({
        onSet() {
          throw new Error('onSet')
        },
      })
      .commit(session)
      .then(
        () => 'committed',
        (error: Error) => error.message,
      )

    expect({
      result,
      session: instance.get()?.refreshToken,
    }).toMatchInlineSnapshot(`
      {
        "result": "committed",
        "session": "refresh-1",
      }
    `)
  })

  test("overtakes a restore at another instance's sign-in of the same user for another Tempo Account", async () => {
    const store = Store.memory()
    const user = { email: 'tempo-id-test@example.org', id: 'user_1' }
    const expiresAt = Date.now() + 3_600_000
    // Both sessions expire at once, so only the later `receivedAt` of the second sign-in makes it
    // newer, also where both are created in the same millisecond.
    const session = (address: `0x${string}`, options: { receivedAt: number }) =>
      Session.from({
        accessToken: `access-${address}`,
        address,
        expiresAt,
        receivedAt: options.receivedAt,
        refreshToken: `refresh-${address}`,
        user,
      })
    const instance = () =>
      create({
        chainId: () => 42431,
        enabled: true,
        name: 'tempo-id:session',
        signOut: () => Promise.resolve(),
        store,
      })
    const a = instance()
    const b = instance()
    await a.change().commit(session('0xa', { receivedAt: 1 }))
    await b.load()

    const restore = a.change({ restore: true })
    await b.change().commit(session('0xb', { receivedAt: 2 }))
    await expect.poll(() => a.get()?.address).toBe('0xb')

    expect(restore.overtaken()).toMatchInlineSnapshot(`true`)
  })

  test('commits a sign-in that started while a sign-out without a logout ran', async () => {
    const user = { email: 'tempo-id-test@example.org', id: 'user_1' }
    const session = (token: string) =>
      Session.from({
        accessToken: `access-${token}`,
        expiresAt: Date.now() + 3_600_000,
        refreshToken: `refresh-${token}`,
        user,
      })
    const instance = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store: Store.memory(),
    })
    await instance.change().commit(session('held'))

    // A switch of accounts in one click handler: the sign-in starts before the sign-out settles.
    const signOut = instance.signOut()
    const signIn = instance.change({ followsSignOut: true, signIn: true })
    await signOut
    const overtaken = signIn.overtaken()
    const result = await signIn.commit(session('next')).then(
      () => 'committed',
      (error: Error) => error.name,
    )

    expect({
      overtaken,
      result,
      session: instance.get()?.refreshToken,
      status: instance.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "overtaken": false,
        "result": "committed",
        "session": "refresh-next",
        "status": "signedIn",
      }
    `)
  })

  describe('a sign-in that started while a sign-out without a logout ran', () => {
    const user = { email: 'tempo-id-test@example.org', id: 'user_1' }
    const session = (token: string) =>
      Session.from({
        accessToken: `access-${token}`,
        expiresAt: Date.now() + 3_600_000,
        refreshToken: `refresh-${token}`,
        user,
      })
    /**
     * Returns a store over `backing`. Each `hold` holds the next read of the session that no earlier
     * `hold` holds, until the function that it returns runs.
     */
    const holding = (backing: Store.Store) => {
      const gates: PromiseWithResolvers<void>[] = []
      let waiting = 0
      return {
        hold() {
          const gate = Promise.withResolvers<void>()
          gates.push(gate)
          return () => gate.resolve()
        },
        store: {
          ...backing,
          async getItem(key: string) {
            const gate = key === 'tempo-id:session' ? gates.shift() : undefined
            if (gate) {
              waiting++
              await gate.promise
              waiting--
            }
            return backing.getItem(key)
          },
        } satisfies Store.Store,
        /** The number of reads that wait now. */
        waiting: () => waiting,
      }
    }
    const options = {
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
    }

    test('yields to a sign-out that joins that one before it empties the session', async () => {
      const backing = Store.memory()
      const store = holding(backing)
      const instance = create({ ...options, store: store.store })
      await instance.change().commit(session('held'))

      // The first sign-out waits for its read of the store, so the second joins it before it empties
      // the session.
      const release = store.hold()
      const first = instance.signOut()
      const signIn = instance.change({ followsSignOut: true, signIn: true })
      const second = instance.signOut()
      const overtaken = signIn.overtaken()
      const result = signIn.commit(session('next')).then(
        () => 'committed',
        (error: Error) => error.name,
      )
      release()
      await Promise.all([first, second])

      expect({
        overtaken,
        result: await result,
        signedOut: await instance.signedOut(),
        status: instance.status.get().status,
        stored: await backing.getItem('tempo-id:session:signed-out'),
      }).toMatchInlineSnapshot(`
        {
          "overtaken": true,
          "result": "Accounts.SupersededError",
          "signedOut": true,
          "status": "signedOut",
          "stored": true,
        }
      `)
    })

    test('yields to that sign-out without `followsSignOut`', async () => {
      const instance = create({ ...options, store: Store.memory() })
      await instance.change().commit(session('held'))

      const signOut = instance.signOut()
      const change = instance.change()
      await signOut
      const overtaken = change.overtaken()
      const result = await change.commit(session('next')).then(
        () => 'committed',
        (error: Error) => error.name,
      )

      expect({
        overtaken,
        result,
        session: instance.get()?.refreshToken,
        status: instance.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "overtaken": true,
          "result": "Accounts.SupersededError",
          "session": undefined,
          "status": "signedOut",
        }
      `)
    })

    test("yields to another instance's sign-out that arrives before that one empties the session", async () => {
      const backing = Store.memory()
      const store = holding(backing)
      const a = create({ ...options, store: store.store })
      const b = create({ ...options, store: backing })
      await a.change().commit(session('held'))
      await b.load()

      const release = store.hold()
      const signOut = a.signOut()
      const signIn = a.change({ followsSignOut: true, signIn: true })
      await expect.poll(() => store.waiting()).toBe(1)
      await b.signOut()
      // The start of the sign-out here counted one, and the message of the other one counts one.
      await expect.poll(() => a.actor!.getSnapshot().context.interrupts).toBe(2)
      release()
      await signOut
      const overtaken = signIn.overtaken()
      const result = await signIn.commit(session('next')).then(
        () => 'committed',
        (error: Error) => error.name,
      )

      expect({
        overtaken,
        result,
        session: a.get()?.refreshToken,
        status: a.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "overtaken": true,
          "result": "Accounts.SupersededError",
          "session": undefined,
          "status": "signedOut",
        }
      `)
    })

    test("yields to another instance's sign-in that saves before that one empties the session", async () => {
      const backing = Store.memory()
      const store = holding(backing)
      const a = create({ ...options, store: store.store })
      const c = create({ ...options, store: backing })
      await a.change().commit(session('held'))
      await c.load()

      const release = store.hold()
      const signOut = a.signOut()
      const signIn = a.change({ followsSignOut: true, signIn: true })
      await expect.poll(() => store.waiting()).toBe(1)
      await c.change({ signIn: true }).commit(session('later'))
      // The start of the sign-out here counted one, and the message of the sign-in counts one.
      await expect.poll(() => a.actor!.getSnapshot().context.interrupts).toBe(2)
      release()
      await signOut
      const overtaken = signIn.overtaken()
      const result = await signIn.commit(session('next')).then(
        () => 'committed',
        (error: Error) => error.name,
      )

      expect({
        overtaken,
        result,
        session: a.get()?.refreshToken,
      }).toMatchInlineSnapshot(`
        {
          "overtaken": true,
          "result": "Accounts.SupersededError",
          "session": undefined,
        }
      `)
    })

    test("follows that one at another instance's refresh that saves before that one empties the session", async () => {
      const backing = Store.memory()
      const store = holding(backing)
      const a = create({ ...options, store: store.store })
      const c = create({ ...options, store: backing })
      await a.change().commit(session('held'))
      await c.load()
      const messages: unknown[] = []
      backing.connect!('tempo-id:session', (message) => {
        messages.push(message)
      })

      const release = store.hold()
      const signOut = a.signOut()
      const signIn = a.change({ followsSignOut: true, signIn: true })
      await expect.poll(() => store.waiting()).toBe(1)
      await c.change({ update: true }).commit(session('held-refreshed'))
      // The message of the refresh reached the instances on the store.
      await expect.poll(() => messages.length).toBe(1)
      const interrupts = a.actor!.getSnapshot().context.interrupts
      release()
      await signOut
      const overtaken = signIn.overtaken()
      const result = await signIn.commit(session('next')).then(
        () => 'committed',
        (error: Error) => error.name,
      )

      expect({
        interrupts,
        overtaken,
        result,
        session: a.get()?.refreshToken,
        status: a.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "interrupts": 1,
          "overtaken": false,
          "result": "committed",
          "session": "refresh-next",
          "status": "signedIn",
        }
      `)
    })

    test("yields to another instance's sign-out that arrives after that one empties the session, before it ends", async () => {
      const backing = Store.memory()
      const store = holding(backing)
      const a = create({ ...options, store: store.store })
      const b = create({ ...options, store: backing })
      await a.change().commit(session('held'))
      await b.load()

      // The sign-out here empties the session, and then waits for its read of the store under the
      // lock.
      store.hold()()
      const release = store.hold()
      const signOut = a.signOut()
      const signIn = a.change({ followsSignOut: true, signIn: true })
      await expect.poll(() => a.status.get().status).toBe('signedOut')
      await expect.poll(() => store.waiting()).toBe(1)
      const signingOut = b.signOut()
      await expect.poll(() => a.actor!.getSnapshot().context.interrupts).toBe(2)
      release()
      await Promise.all([signOut, signingOut])
      const result = await signIn.commit(session('next')).then(
        () => 'committed',
        (error: Error) => error.name,
      )

      expect({
        result,
        session: a.get()?.refreshToken,
        status: a.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "result": "Accounts.SupersededError",
          "session": undefined,
          "status": "signedOut",
        }
      `)
    })

    test('yields to a sign-out that starts here after it, before that one empties the session', async () => {
      const backing = Store.memory()
      const store = holding(backing)
      const instance = create({ ...options, store: store.store })
      await instance.change().commit(session('held'))

      const first = instance.signOut()
      const signIn = instance.change({ followsSignOut: true, signIn: true })
      await first
      // The later sign-out waits for its read of the store, so it has not emptied the session yet.
      const release = store.hold()
      const second = instance.signOut({ everywhere: true })
      await expect.poll(() => store.waiting()).toBe(1)
      const overtaken = signIn.overtaken()
      const result = await signIn.commit(session('next')).then(
        () => 'committed',
        (error: Error) => error.name,
      )
      release()
      await second

      expect({
        overtaken,
        result,
        session: instance.get()?.refreshToken,
        status: instance.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "overtaken": true,
          "result": "Accounts.SupersededError",
          "session": undefined,
          "status": "signedOut",
        }
      `)
    })
  })

  test("applies another instance's sign-out at once while a revocation of a discarded session holds the lock", async () => {
    const store = Store.memory()
    const user = { email: 'tempo-id-test@example.org', id: 'user_1' }
    const session = (token: string) =>
      Session.from({
        accessToken: `access-${token}`,
        expiresAt: Date.now() + 3_600_000,
        refreshToken: `refresh-${token}`,
        user,
      })
    // The revocation of `refresh-discarded` answers only at the release.
    const revoking: (() => void)[] = []
    const instance = () =>
      create({
        chainId: () => 42431,
        enabled: true,
        name: 'tempo-id:session',
        signOut: async (session) => {
          if (session?.refreshToken !== 'refresh-discarded') return
          await new Promise<void>((resolve) => revoking.push(resolve))
        },
        store,
      })
    const a = instance()
    const b = instance()
    await a.change().commit(session('signed-in'))
    await b.load()
    b.discard(session('discarded'))
    await expect.poll(() => revoking.length).toBe(1)

    const restore = b.change({ restore: true })
    const signOut = a.signOut()
    await expect.poll(() => b.get()).toBeUndefined()
    const overtaken = restore.overtaken()
    for (const release of revoking) release()
    await signOut

    expect(overtaken).toMatchInlineSnapshot(`true`)
  })

  test('resumes a deferred status subscription load when a tracked read rejects before loading', async () => {
    const signOut = async () => {}
    const empty = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut,
      store: Store.memory(),
    })
    const store = Store.memory()
    const saved = Session.from({
      accessToken: 'access-saved',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-saved',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    await create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut,
      store,
    })
      .change()
      .commit(saved)
    const restored = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut,
      store,
    })

    const emptyRead = empty.read(async () => {
      await Promise.resolve()
      throw new Error('load failed')
    })
    const restoredRead = restored.read(async () => {
      await Promise.resolve()
      throw new Error('load failed')
    })
    empty.hydrate()
    restored.hydrate()
    const during = {
      empty: empty.status.get().status,
      restored: restored.status.get().status,
    }
    await Promise.allSettled([emptyRead, restoredRead])
    await expect.poll(() => empty.status.get().status).toBe('signedOut')
    await expect.poll(() => restored.status.get().status).toBe('signedIn')

    expect({
      during,
      settled: {
        empty: empty.status.get().status,
        restored: restored.status.get().status,
      },
    }).toMatchInlineSnapshot(`
      {
        "during": {
          "empty": "pending",
          "restored": "pending",
        },
        "settled": {
          "empty": "signedOut",
          "restored": "signedIn",
        },
      }
    `)
  })

  test('resolves `reads` once the last read ends, also a read that starts before an earlier one ends', async () => {
    const instance = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store: Store.memory(),
    })
    const deferred = () => {
      let resolve = () => {}
      const promise = new Promise<void>((resolve_) => {
        resolve = resolve_
      })
      return { promise, resolve }
    }
    const events: string[] = []

    expect(await instance.reads()).toMatchInlineSnapshot(`false`)

    const first = deferred()
    const second = deferred()
    const reading = instance.read(() => first.promise)
    const reads = instance.reads().then((read) => {
      events.push('reads')
      return read
    })
    const next = instance.read(() => second.promise)
    first.resolve()
    await reading
    events.push('first')
    second.resolve()
    await next
    events.push('second')

    expect(await reads).toMatchInlineSnapshot(`true`)
    expect(events).toMatchInlineSnapshot(`
      [
        "first",
        "second",
        "reads",
      ]
    `)
    expect(await instance.reads()).toMatchInlineSnapshot(`false`)
  })

  test('resolves `reads` with `false` once the actor stops during a read, also for a call after the stop', async () => {
    const instance = create({
      chainId: () => 42431,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.resolve(),
      store: Store.memory(),
    })
    let resolve = () => {}
    const reading = instance.read(
      () =>
        new Promise<void>((resolve_) => {
          resolve = resolve_
        }),
    )
    const reads = instance.reads()
    instance.actor!.stop()

    expect(await reads).toMatchInlineSnapshot(`false`)
    expect(await instance.reads()).toMatchInlineSnapshot(`false`)
    resolve()
    await reading
  })

  test('empties an expired session on update commit without flashing signedIn and revokes the new refresh token', async () => {
    const store = Store.memory()
    const revoked: (string | undefined)[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const expiry = Math.floor(Date.now() / 1_000) + 1
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const accessKey = {
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      chainId: 1337,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey: accessKeyPrivateKey,
    } as const
    const initial = Session.from({
      accessKey,
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut: (session) => {
        revoked.push(session?.refreshToken)
        return Promise.resolve()
      },
      store,
    })
    await instance.change().commit(initial)

    const transitions: string[] = []
    let previous = instance.status.get().status
    const unsubscribe = instance.status.subscribe(() => {
      const next = instance.status.get().status
      if (next !== previous) {
        transitions.push(`${previous} -> ${next}`)
        previous = next
      }
    })
    onTestFinished(unsubscribe)

    const update = instance.change({ sent: 'refresh-1', update: true })
    await expect
      .poll(() => instance.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')
    await update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    await expect.poll(() => revoked.length, { timeout: 2_000 }).toBe(1)
    const persisted = (await store.getItem('tempo-id:session')) as
      | { state?: { session?: Session.Any } }
      | undefined

    expect({
      current: instance.get(),
      revoked,
      saved: persisted?.state?.session,
      status: instance.status.get().status,
      transitions,
    }).toMatchInlineSnapshot(`
      {
        "current": undefined,
        "revoked": [
          "refresh-2",
        ],
        "saved": undefined,
        "status": "signedOut",
        "transitions": [
          "signedIn -> signedOut",
        ],
      }
    `)
  })

  test("marks the rotated refresh token so another instance's waiting sign-out skips it on an expired update commit", async () => {
    const store = Store.memory()
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const expiry = Math.floor(Date.now() / 1_000) + 1
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const accessKey = {
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      chainId: 1337,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey: accessKeyPrivateKey,
    } as const
    const initial = Session.from({
      accessKey,
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const make = () =>
      create({
        chainId: () => 1337,
        enabled: true,
        name: 'tempo-id:session',
        signOut: async (session, options) => {
          if (session?.refreshToken) {
            revoked.push(session.refreshToken)
            await options?.onRevoked?.()
          }
          for (const entry of options?.pending ?? []) {
            revoked.push(entry.refreshToken)
            await entry.onRevoked()
          }
        },
        store,
      })
    const a = make()
    const b = make()
    await a.change().commit(initial)
    await b.load()

    let releaseRefresh!: () => void
    const held = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const refresh = a.exclusive(async () => {
      const update = a.change({ locked: true, sent: 'refresh-1', update: true })
      entered()
      await held
      await update.commit({
        ...initial,
        accessToken: 'access-2',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-2',
      })
    })
    await ready

    // Instance B starts signing out while A holds the lock for the refresh of refresh-1,
    // capturing refresh-1 from the store before A's expired commit empties it.
    const signOut = b.signOut()
    await expect.poll(() => b.get()).toBeUndefined()
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    releaseRefresh()
    await Promise.all([refresh, signOut])
    const revokedOnSignOut = [...revoked]
    // Drain the exclusive queue so A's background revocation has settled too.
    await a.exclusive(() => Promise.resolve())
    const remaining = await store.getItem('tempo-id:session:unanswered')

    expect({
      remaining,
      revoked,
      revokedOnSignOut,
    }).toMatchInlineSnapshot(`
      {
        "remaining": undefined,
        "revoked": [
          "refresh-2",
        ],
        "revokedOnSignOut": [
          "refresh-2",
        ],
      }
    `)
  })

  test('skips revoking an expired update token after an intervening everywhere sign-out', async () => {
    const backing = Store.memory()
    let holdEmpty: Promise<void> | undefined
    let releaseEmpty!: () => void
    let emptyReached!: () => void
    const emptyStarted = new Promise<void>((resolve) => {
      emptyReached = resolve
    })
    const store = Store.from({
      getItem: (key) => backing.getItem(key),
      removeItem: (key) => backing.removeItem(key),
      async setItem(key, value) {
        const state = (value as { state?: { session?: unknown } } | undefined)
          ?.state
        if (
          key === 'tempo-id:session' &&
          state &&
          !state.session &&
          holdEmpty
        ) {
          emptyReached()
          await holdEmpty
        }
        await backing.setItem(key, value)
      },
    })
    const calls: {
      logout: boolean | undefined
      pending: string[]
      token: string | undefined
    }[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const expiry = Math.floor(Date.now() / 1_000) + 1
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const accessKey = {
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      chainId: 1337,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey: accessKeyPrivateKey,
    } as const
    const initial = Session.from({
      accessKey,
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut: async (session, options) => {
        const logout =
          typeof options?.logout === 'function'
            ? await options.logout()
            : options?.logout
        const pending: string[] = []
        for (const entry of options?.pending ?? []) {
          pending.push(entry.refreshToken)
          await entry.onRevoked()
        }
        calls.push({ logout, pending, token: session?.refreshToken })
        if (logout) options?.onLoggedOut?.()
        await options?.onRevoked?.()
      },
      store,
    })
    await instance.change().commit(initial)

    const update = instance.change({ sent: 'refresh-1', update: true })
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    holdEmpty = new Promise<void>((resolve) => {
      releaseEmpty = resolve
    })
    const committed = update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    await emptyStarted
    const signedOut = instance.signOut({ everywhere: true })
    releaseEmpty()
    await Promise.all([committed, signedOut])
    // Drain the exclusive queue so any scheduled revocation has settled.
    await instance.exclusive(() => Promise.resolve())

    expect(calls).toMatchInlineSnapshot(`
      [
        {
          "logout": true,
          "pending": [
            "refresh-2",
          ],
          "token": undefined,
        },
      ]
    `)
  })

  test('skips revoking an expired update successor shared in the rotation ledger', async () => {
    const store = Store.memory()
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const expiry = Math.floor(Date.now() / 1_000) + 1
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const accessKey = {
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      chainId: 1337,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey: accessKeyPrivateKey,
    } as const
    const initial = Session.from({
      accessKey,
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut: async (session, options) => {
        if (session?.refreshToken) {
          revoked.push(session.refreshToken)
          await options?.onRevoked?.()
        }
      },
      store,
    })
    await instance.change().commit(initial)

    const update = instance.change({ sent: 'refresh-1', update: true })
    // Another process on the shared store received the same successor and recorded the rotation.
    await store.setItem('tempo-id:session:rotated', [
      {
        at: Date.now(),
        from: Hash.sha256(Bytes.fromString('refresh-1'), { as: 'Hex' }),
        to: 'refresh-2',
      },
    ])
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    await update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    // Drain the exclusive queue so any scheduled revocation has settled.
    await instance.exclusive(() => Promise.resolve())

    expect(revoked).toMatchInlineSnapshot(`[]`)
  })

  test('ordinary signOut waits for an expired update successor revocation before resolving', async () => {
    const store = Store.memory()
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const expiry = Math.floor(Date.now() / 1_000) + 1
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const accessKey = {
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      chainId: 1337,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey: accessKeyPrivateKey,
    } as const
    const initial = Session.from({
      accessKey,
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut: async (session, options) => {
        if (session?.refreshToken) {
          revoked.push(session.refreshToken)
          await options?.onRevoked?.()
        }
        for (const entry of options?.pending ?? []) {
          revoked.push(entry.refreshToken)
          await entry.onRevoked()
        }
      },
      store,
    })
    await instance.change().commit(initial)

    let releaseRefresh!: () => void
    const held = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const committing = instance.exclusive(async () => {
      const update = instance.change({
        locked: true,
        sent: 'refresh-1',
        update: true,
      })
      entered()
      await held
      await update.commit({
        ...initial,
        accessToken: 'access-2',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-2',
      })
    })
    await ready
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    const signingOut = instance.signOut()
    releaseRefresh()
    await signingOut
    const revokedOnSignOut = [...revoked]
    await committing
    await instance.exclusive(() => Promise.resolve())
    const remaining = await store.getItem('tempo-id:session:unanswered')

    expect({
      remaining,
      revoked,
      revokedOnSignOut,
    }).toMatchInlineSnapshot(`
      {
        "remaining": undefined,
        "revoked": [
          "refresh-2",
        ],
        "revokedOnSignOut": [
          "refresh-2",
        ],
      }
    `)
  })

  test('serializes expired update bookkeeping under exclusive for unlocked callers', async () => {
    const store = Store.memory()
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 1,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut(session) {
        if (session?.refreshToken) revoked.push(session.refreshToken)
        return Promise.reject(new Error('offline'))
      },
      store,
    })
    const initial = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey: accessKeyPrivateKey,
      },
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    await instance.change().commit(initial)
    const update = instance.change({ sent: 'refresh-1', update: true })
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)

    let releaseLock!: () => void
    const held = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const holding = instance.exclusive(async () => {
      entered()
      await held
      await store.setItem('tempo-id:session:unanswered', ['prior-unanswered'])
    })
    await ready

    const committing = update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    releaseLock()
    await holding
    await committing
    await instance.exclusive(() => Promise.resolve())
    const queued = await store.getItem('tempo-id:session:unanswered')

    expect({ queued, revoked }).toMatchInlineSnapshot(`
      {
        "queued": [
          "prior-unanswered",
          "refresh-2",
        ],
        "revoked": [
          "refresh-2",
        ],
      }
    `)
  })

  test('keeps queued expired-update token in unanswered when rotation read fails during revocation', async () => {
    const backing = Store.memory()
    let failRotations = false
    const store = Store.from({
      async getItem(key) {
        if (key === 'tempo-id:session:rotated' && failRotations)
          throw new Error('store unavailable')
        return backing.getItem(key)
      },
      removeItem: (key) => backing.removeItem(key),
      async setItem(key, value) {
        await backing.setItem(key, value)
        if (key === 'tempo-id:session:unanswered') failRotations = true
      },
    })
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 1,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut(session) {
        if (session?.refreshToken) revoked.push(session.refreshToken)
        return Promise.resolve()
      },
      store,
    })
    const initial = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey: accessKeyPrivateKey,
      },
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    await instance.change().commit(initial)
    const update = instance.change({ sent: 'refresh-1', update: true })
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)

    await update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    await instance.exclusive(() => Promise.resolve())
    const queued = await backing.getItem('tempo-id:session:unanswered')

    expect({ queued, revoked }).toMatchInlineSnapshot(`
      {
        "queued": [
          "refresh-2",
        ],
        "revoked": [],
      }
    `)
  })

  test('skips second expired-update revocation when an intervening sign-out removed the token after a failed revoked write', async () => {
    const backing = Store.memory()
    const store = Store.from({
      getItem: (key) => backing.getItem(key),
      removeItem: (key) => backing.removeItem(key),
      async setItem(key, value) {
        if (key === 'tempo-id:session:revoked')
          throw new Error('revoked write failed')
        return backing.setItem(key, value)
      },
    })
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 1,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const initial = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey: accessKeyPrivateKey,
      },
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      async signOut(session, options) {
        if (session?.refreshToken) {
          revoked.push(session.refreshToken)
          await options?.onRevoked?.()
        }
        for (const entry of options?.pending ?? []) {
          revoked.push(entry.refreshToken)
          await entry.onRevoked()
        }
      },
      store,
    })
    await instance.change().commit(initial)

    let releaseRefresh!: () => void
    const held = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const committing = instance.exclusive(async () => {
      const update = instance.change({
        locked: true,
        sent: 'refresh-1',
        update: true,
      })
      entered()
      await held
      await update.commit({
        ...initial,
        accessToken: 'access-2',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-2',
      })
    })
    await ready
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    const signingOut = instance.signOut()
    releaseRefresh()
    await signingOut
    await committing
    await instance.exclusive(() => Promise.resolve())
    const remaining = await backing.getItem('tempo-id:session:unanswered')

    expect({ remaining, revoked }).toMatchInlineSnapshot(`
      {
        "remaining": undefined,
        "revoked": [
          "refresh-2",
        ],
      }
    `)
  })

  test('retains a deferred expired-update successor across rotation read failures until a later sign-out can verify and revoke it', async () => {
    const backing = Store.memory()
    let failRotations = true
    const store = Store.from({
      async getItem(name) {
        if (failRotations && name === 'tempo-id:session:rotated')
          throw new Error('rotations unavailable')
        return backing.getItem(name)
      },
      removeItem: (name) => backing.removeItem(name),
      setItem: (name, value) => backing.setItem(name, value),
    })
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 1,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const initial = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey: accessKeyPrivateKey,
      },
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      async signOut(session, options) {
        if (session?.refreshToken) {
          revoked.push(session.refreshToken)
          await options?.onRevoked?.()
        }
        for (const entry of options?.pending ?? []) {
          revoked.push(entry.refreshToken)
          await entry.onRevoked()
        }
      },
      store,
    })
    await instance.change().commit(initial)

    const update = instance.change({ sent: 'refresh-1', update: true })
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    await update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    // Wait for the background expired-update check to finish while rotations are still unreadable.
    await instance.exclusive(() => Promise.resolve())
    const beforeRecovery = [...revoked]
    const unavailable = await instance
      .signOut()
      .catch((error: unknown) => (error as Error).message)

    failRotations = false
    await instance.signOut()
    const remaining = await backing.getItem('tempo-id:session:unanswered')

    expect({
      beforeRecovery,
      remaining,
      revoked,
      unavailable,
    }).toMatchInlineSnapshot(`
      {
        "beforeRecovery": [],
        "remaining": undefined,
        "revoked": [
          "refresh-2",
        ],
        "unavailable": "rotations unavailable",
      }
    `)
  })

  test('drops a deferred expired-update successor on later sign-out when rotations show it was shared', async () => {
    const backing = Store.memory()
    let failRotations = true
    const store = Store.from({
      async getItem(name) {
        if (failRotations && name === 'tempo-id:session:rotated')
          throw new Error('rotations unavailable')
        return backing.getItem(name)
      },
      removeItem: (name) => backing.removeItem(name),
      setItem: (name, value) => backing.setItem(name, value),
    })
    const revoked: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 1,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const initial = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey: accessKeyPrivateKey,
      },
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      async signOut(session, options) {
        if (session?.refreshToken) {
          revoked.push(session.refreshToken)
          await options?.onRevoked?.()
        }
        for (const entry of options?.pending ?? []) {
          revoked.push(entry.refreshToken)
          await entry.onRevoked()
        }
      },
      store,
    })
    await instance.change().commit(initial)

    const update = instance.change({ sent: 'refresh-1', update: true })
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    // Another process recorded a rotation to `refresh-2` before this commit ran while rotations
    // were unreadable here; this commit must not overwrite it with a truncated marker.
    await backing.setItem('tempo-id:session:rotated', [
      { at: Date.now(), from: '0xother', to: 'refresh-2' },
    ])
    await update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    await instance.exclusive(() => Promise.resolve())
    const beforeRecovery = [...revoked]
    const storedRotations = (await backing.getItem(
      'tempo-id:session:rotated',
    )) as
      | readonly { from: string; to?: string; truncated?: boolean }[]
      | null
      | undefined

    failRotations = false
    await instance.signOut()

    expect({
      beforeRecovery,
      preservedPeerEntry: storedRotations?.some(
        (entry) => entry.to === 'refresh-2' && !entry.truncated,
      ),
      revoked,
    }).toMatchInlineSnapshot(`
      {
        "beforeRecovery": [],
        "preservedPeerEntry": true,
        "revoked": [],
      }
    `)
  })

  test('calls onUnanswered for post-erasure deferred verification errors and not for failed store erasure', async () => {
    const backing = Store.memory()
    let failErase = false
    const store = Store.from({
      async getItem(name) {
        if (name === 'tempo-id:session:rotated')
          throw new Error('rotations unavailable')
        return backing.getItem(name)
      },
      removeItem: (name) => backing.removeItem(name),
      async setItem(name, value) {
        if (failErase && name === 'tempo-id:session')
          throw new Error('erase failed')
        return backing.setItem(name, value)
      },
    })
    const unansweredErrors: unknown[] = []
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 1,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const initial = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey: accessKeyPrivateKey,
      },
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      onUnanswered(error) {
        unansweredErrors.push(error)
      },
      signOut: async () => {},
      store,
    })
    await instance.change().commit(initial)

    const update = instance.change({ sent: 'refresh-1', update: true })
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    await update.commit({
      ...initial,
      accessToken: 'access-2',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-2',
    })
    await instance.exclusive(() => Promise.resolve())

    let deferredError: unknown
    try {
      await instance.signOut()
    } catch (error) {
      deferredError = error
    }
    expect(deferredError).toBeInstanceOf(Error)
    expect((deferredError as Error).message).toBe('rotations unavailable')
    expect(unansweredErrors).toContain(deferredError)

    unansweredErrors.length = 0
    const freshAuthorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 3_600,
      type: 'secp256k1',
    })
    const freshSignature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(freshAuthorization),
      privateKey: owner,
    })
    await instance.change().commit(
      Session.from({
        ...initial,
        accessKey: {
          ...initial.accessKey!,
          keyAuthorization: KeyAuthorization.toRpc(
            KeyAuthorization.from(freshAuthorization, {
              signature: freshSignature,
            }),
          ),
        },
        accessToken: 'access-3',
        refreshToken: 'refresh-3',
      }),
    )
    failErase = true
    let eraseError: unknown
    try {
      await instance.signOut()
    } catch (error) {
      eraseError = error
    }
    expect(eraseError).toBeInstanceOf(Error)
    expect((eraseError as Error).message).toBe('erase failed')
    expect(unansweredErrors).toEqual([])
  })

  test('rejects a cross-instance sign-out when the queued expired-update successor revocation receives no answer', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const accessKeyPrivateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: accessKeyPrivateKey }),
      ),
      chainId: 1337n,
      expiry: Math.floor(Date.now() / 1_000) + 1,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const initial = Session.from({
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 1337,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey: accessKeyPrivateKey,
      },
      accessToken: 'access-1',
      expiresAt: Date.now() + 3_600_000,
      refreshToken: 'refresh-1',
      user: { email: 'tempo-id-test@example.org', id: 'user_1' },
    })
    const a = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut: () => Promise.reject(new Error('offline')),
      store,
    })
    const b = create({
      chainId: () => 1337,
      enabled: true,
      name: 'tempo-id:session',
      signOut: (_session, options) => {
        for (const entry of options?.pending ?? [])
          entry.onUnanswered?.(new Error('offline'))
        return Promise.resolve()
      },
      store,
    })
    await a.change().commit(initial)
    await b.load()

    let releaseRefresh!: () => void
    const held = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const refresh = a.exclusive(async () => {
      const update = a.change({ locked: true, sent: 'refresh-1', update: true })
      entered()
      await held
      await update.commit({
        ...initial,
        accessToken: 'access-2',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-2',
      })
    })
    await ready

    const signOut = b
      .signOut()
      .then(() => undefined)
      .catch((error: unknown) => (error as Error).message)
    await expect.poll(() => b.get()).toBeUndefined()
    await expect
      .poll(() => Session.expired(initial), { timeout: 5_000 })
      .toBe(true)
    releaseRefresh()
    const [, error] = await Promise.all([refresh, signOut])
    await a.exclusive(() => Promise.resolve())
    const remaining = await store.getItem('tempo-id:session:unanswered')

    expect({ error, remaining }).toMatchInlineSnapshot(`
      {
        "error": "offline",
        "remaining": [
          "refresh-2",
        ],
      }
    `)
  })

  test('restores and expires a session with an access key in a runtime without `WeakRef`', async () => {
    const output = await Esbuild.build({
      bundle: true,
      conditions: ['workerd', 'worker', 'browser'],
      external: ['cloudflare:workers'],
      format: 'esm',
      logLevel: 'silent',
      platform: 'browser',
      stdin: {
        contents: [
          "import { DurableObject } from 'cloudflare:workers'",
          "import * as Session from '../Session.ts'",
          "import * as DurableObjectStore from '../stores/DurableObject.ts'",
          "import { create } from './Session.ts'",
          'export class STORE extends DurableObject {',
          '  store = DurableObjectStore.create(this.ctx.storage)',
          '  alarm() { return this.store.alarm() }',
          '  async fetch(request) {',
          "    if (new URL(request.url).pathname === '/read') return Response.json(this.read())",
          '    const store = this.store',
          '    const name = \'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",42431]\'',
          '    const now = Date.now()',
          '    const ousd = "0x20c0000000000000000000006a37DA5C996874BE"',
          '    const make = (expirySeconds) => Session.from({',
          '      accessKey: {',
          "        account: '0x1111111111111111111111111111111111111111',",
          '        chainId: 42431,',
          '        keyAuthorization: {',
          "          address: '0x2222222222222222222222222222222222222222',",
          "          chainId: '0xa5bf',",
          "          expiry: '0x' + expirySeconds.toString(16),",
          "          keyId: '0x2222222222222222222222222222222222222222',",
          "          keyType: 'secp256k1',",
          '          limits: [{ limit: "0x5f5e100", token: ousd }],',
          "          signature: { r: '0x1', s: '0x2', type: 'secp256k1', yParity: '0x0' },",
          '        },',
          '        lifetime: 86400,',
          "        privateKey: '0x0000000000000000000000000000000000000000000000000000000000000001',",
          '      },',
          "      accessToken: 'access-token',",
          '      expiresAt: now + 3_600_000,',
          "      refreshToken: 'refresh-token',",
          "      user: { email: 'user@example.com', id: 'user_1' },",
          '    })',
          '    await store.setItem(name, { state: { session: make(Math.floor(now / 1000) + 86_400) }, version: 0 })',
          '    const restored = create({ chainId: () => 42431, enabled: true, name, signOut: () => Promise.resolve(), store })',
          '    const live = await restored.load()',
          '    const restoredStatus = restored.status.get().status',
          '    await restored.signOut()',
          '    const signedOutStatus = restored.status.get().status',
          '    await store.setItem(name, { state: { session: make(Math.ceil((Date.now() + 1_200) / 1000)) }, version: 0 })',
          '    const expiring = create({ chainId: () => 42431, enabled: true, name, signOut: () => Promise.resolve(), store })',
          '    await expiring.load()',
          '    const beforeExpiry = expiring.status.get().status',
          '    this.read = () => ({ afterExpiry: expiring.status.get().status })',
          '    return Response.json({',
          '      beforeExpiry,',
          '      restoredStatus,',
          '      signedOutStatus,',
          '      user: live?.user?.email,',
          '      weakRef: typeof WeakRef,',
          '    })',
          '  }',
          '}',
          'export default {',
          "  fetch: (request, env) => env.STORE.get(env.STORE.idFromName('store')).fetch(request),",
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2025-01-01',
        compatibilityFlags: ['nodejs_compat'],
        durableObjects: { STORE: { className: 'STORE', useSQLite: true } },
        modules: true,
        script: output.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => miniflare.dispose())

    const response = await miniflare.dispatchFetch('http://localhost/')
    const result = (await response.json()) as unknown
    expect(result).toMatchInlineSnapshot(`
      {
        "beforeExpiry": "signedIn",
        "restoredStatus": "signedIn",
        "signedOutStatus": "signedOut",
        "user": "user@example.com",
        "weakRef": "undefined",
      }
    `)

    await expect
      .poll(
        async () =>
          (await (
            await miniflare.dispatchFetch('http://localhost/read')
          ).json()) as unknown,
        { timeout: 5_000 },
      )
      .toEqual({ afterExpiry: 'signedOut' })
  }, 30_000)

  test('keeps the signed-out mark after a sign-out with `everywhere` in workerd, whose global holds `WorkerGlobalScope` but whose requests send no cookie of a browser', async () => {
    const output = await Esbuild.build({
      bundle: true,
      conditions: ['workerd', 'worker', 'browser'],
      external: ['cloudflare:workers'],
      format: 'esm',
      logLevel: 'silent',
      platform: 'browser',
      stdin: {
        contents: [
          "import { DurableObject } from 'cloudflare:workers'",
          "import * as Session from '../Session.ts'",
          "import * as DurableObjectStore from '../stores/DurableObject.ts'",
          "import { create } from './Session.ts'",
          'export class STORE extends DurableObject {',
          '  store = DurableObjectStore.create(this.ctx.storage)',
          '  alarm() { return this.store.alarm() }',
          '  async fetch() {',
          '    const store = this.store',
          '    const name = \'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",42431]\'',
          "    const session = Session.from({ accessToken: 'access-token', expiresAt: Date.now() + 3_600_000, refreshToken: 'refresh-token', user: { email: 'user@example.com', id: 'user_1' } })",
          '    await store.setItem(name, { state: { session }, version: 0 })',
          '    const instance = create({ chainId: () => 42431, enabled: true, name, signOut: () => Promise.resolve(), store })',
          '    await instance.load()',
          '    await instance.signOut({ everywhere: true })',
          '    const [logout, marked] = await Promise.all([store.getItem(`${name}:signed-out:logout`), store.getItem(`${name}:signed-out`)])',
          '    return Response.json({',
          '      logout: logout ?? null,',
          "      marked: typeof marked === 'string' ? 'logout' : (marked ?? null),",
          "      workerGlobalScope: 'WorkerGlobalScope' in globalThis,",
          '    })',
          '  }',
          '}',
          'export default {',
          "  fetch: (request, env) => env.STORE.get(env.STORE.idFromName('store')).fetch(request),",
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2025-01-01',
        compatibilityFlags: ['nodejs_compat'],
        durableObjects: { STORE: { className: 'STORE', useSQLite: true } },
        modules: true,
        script: output.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => miniflare.dispose())

    const response = await miniflare.dispatchFetch('http://localhost/')

    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "logout": null,
        "marked": "logout",
        "workerGlobalScope": true,
      }
    `)
  }, 30_000)

  test("sends no revocation of another context's refresh of a token that a disconnection revoked", async () => {
    const name = 'tempo-id:session'
    const backing = Store.memory()
    const revoked: (string | undefined)[] = []
    const session = (refreshToken: string, expiresAt: number) =>
      Session.from({
        accessToken: `access-${refreshToken}`,
        expiresAt,
        refreshToken,
        user: { email: 'tempo-id-test@example.org', id: 'user_1' },
      })
    const now = Date.now()
    let signingOut = false
    const tab = create({
      chainId: () => 42431,
      enabled: true,
      name,
      signOut(session) {
        if (session) revoked.push(session.refreshToken)
        return Promise.resolve()
      },
      store: Store.from({
        ...backing,
        async setItem(key, value, options) {
          await backing.setItem(key, value, options)
          if (key !== name || !signingOut) return
          signingOut = false
          // Another context's refresh saves its tokens right after the sign-out's empty write.
          await backing.setItem(name, {
            state: { session: session('r1', now + 7_200_000) },
            version: 0,
          })
        },
      }),
    })
    await tab.change({ signIn: true }).commit(session('r0', now + 3_600_000))

    // The refresh records its rotation before it saves its tokens.
    await backing.setItem(`${name}:rotated`, [
      {
        at: now,
        from: Hash.sha256(Bytes.fromString('r0'), { as: 'Hex' }),
        to: 'r1',
      },
    ])
    signingOut = true
    await tab.signOut({ revoked: 'r0' })

    expect(revoked).toMatchInlineSnapshot(`[]`)
    expect(await tab.stored()).toMatchInlineSnapshot(`undefined`)
  })

  test("reads the rotations beside the session at another instance's refresh, and takes no lock to revoke the rotated refresh token", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    const shared = Store.memory()
    const reads: string[] = []
    // The other instance's store records its reads, by the suffix of each key.
    const recorded = Store.from({
      ...shared,
      getItem(key) {
        reads.push(key.slice(name.length) || 'session')
        return shared.getItem(key)
      },
    })
    const create = (store: Store.Store) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        fetch: () =>
          Promise.resolve(
            Response.json({
              access_token: 'access-1',
              expires_in: 3600,
              refresh_token: 'refresh-1',
              token_type: 'Bearer',
            }),
          ),
        store,
        url: 'http://127.0.0.1:9',
      })
    await shared.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-0',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-0',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = create(shared)
    const other = create(recorded)
    await Promise.all([accounts.session.get(), other.session.get()])
    reads.length = 0

    await accounts.session.refresh()

    await expect
      .poll(async () => (await other.session.get())?.accessToken)
      .toBe('access-1')
    // One round reads both, in either order.
    await expect.poll(() => reads.toSorted()).toEqual([':rotated', 'session'])
  })

  test("revokes the refresh token that an adoption of another instance's session without one drops, after a refresh withdraws its pending rotation of it", async () => {
    const name = 'tempo-id:session'
    const backing = Store.memory()
    const revoked: string[] = []
    let withdraws = false
    const options = {
      chainId: () => 1337,
      enabled: true,
      name,
      signOut: async (
        session: Session.Any | undefined,
        options?: { onRevoked?: (() => Promise<void>) | undefined },
      ) => {
        if (!session?.refreshToken) return
        revoked.push(session.refreshToken)
        await options?.onRevoked?.()
      },
      store: backing,
    }
    // Another context's refresh withdraws its pending rotation, as it sent no request, right after
    // the instance reads the rotations beside the session that it adopts.
    const instance = create({
      ...options,
      store: Store.from({
        ...backing,
        async getItem(key) {
          const value = await backing.getItem(key)
          if (key === `${name}:rotated` && withdraws) {
            withdraws = false
            await backing.setItem(key, [])
          }
          return value
        },
      }),
    })
    await instance.change().commit(
      Session.from({
        accessToken: 'access-0',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-0',
        user: { email: 'user_1@example.org', id: 'user_1' },
      }),
    )
    await backing.setItem(`${name}:rotated`, [
      {
        at: Date.now(),
        from: Hash.sha256(Bytes.fromString('refresh-0'), { as: 'Hex' }),
        id: 'pending-1',
        sentAt: Date.now(),
      },
    ])
    // Another context saves another user's session, which holds no refresh token.
    await backing.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-1',
          expiresAt: Date.now() + 3_600_000,
          user: { email: 'user_2@example.org', id: 'user_2' },
        }),
      },
      version: 0,
    })
    const post = backing.connect!(name, () => {})
    withdraws = true

    post({ at: Date.now() })

    await expect.poll(() => instance.get()?.user?.id).toBe('user_2')
    await expect.poll(() => revoked).toEqual(['refresh-0'])
  })

  for (const everywhere of [false, true])
    test(`revokes the refresh token that a sign-in replaced when a sign-out${everywhere ? ' with "everywhere"' : ''} empties the store before the revocation reads it`, async () => {
      const requests: string[] = []
      const store = Store.memory()
      const make = () =>
        create({
          chainId: () => 1337,
          enabled: true,
          name: 'tempo-id:session',
          signOut: async (session, options) => {
            if (session?.refreshToken) {
              requests.push(session.refreshToken)
              await options?.onRevoked?.()
            }
            const { logout } = options ?? {}
            if (typeof logout === 'function' ? await logout() : logout) {
              requests.push('logout')
              options?.onLoggedOut?.()
            }
          },
          store,
        })
      const session = (id: string) =>
        Session.from({
          accessToken: `access-${id}`,
          expiresAt: Date.now() + 3_600_000,
          refreshToken: `refresh-${id}`,
          user: { email: `${id}@example.org`, id },
        })
      const instance = make()
      await instance.change({ signIn: true }).commit(session('user_1'))
      // Another instance holds the lock, such as for a refresh, so the revocation of the replaced
      // session reads the store only after the sign-out empties it.
      let release = () => {}
      const holding = make().exclusive(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          }),
      )
      await instance.change({ signIn: true }).commit(session('user_2'))

      const signOut = instance.signOut({ everywhere })
      await expect
        .poll(async () =>
          JSON.stringify(await store.getItem('tempo-id:session')),
        )
        .not.toContain('refresh-user_2')
      release()
      await Promise.all([holding, signOut])
      // The revocation of the replaced session runs in the background, so it takes the lock once more.
      await instance.exclusive(() => Promise.resolve())

      // The logout follows both revocations, since a revocation after it counts as a reuse.
      expect(requests).toEqual([
        'refresh-user_1',
        'refresh-user_2',
        ...(everywhere ? ['logout'] : []),
      ])
      expect(await store.getItem('tempo-id:session:unanswered')).toBeUndefined()
    })

  for (const [name, read] of [
    ['before', true],
    ['after', false],
  ] as const)
    test(`revokes the refresh token of its own session beside the one that another context's sign-in saved ${name} the sign-out read the store`, async () => {
      const revoked: string[] = []
      // Each instance stands for a context of its own, such as another process on one Redis, so none
      // hears the changes of the other.
      const { connect: _, ...store } = Store.memory()
      const make = () =>
        create({
          chainId: () => 1337,
          enabled: true,
          name: 'tempo-id:session',
          signOut: async (session, options) => {
            for (const entry of [
              ...(session?.refreshToken
                ? [
                    {
                      onRevoked: options?.onRevoked,
                      refreshToken: session.refreshToken,
                    },
                  ]
                : []),
              ...(options?.pending ?? []),
            ]) {
              revoked.push(entry.refreshToken)
              await entry.onRevoked?.()
            }
          },
          store: Store.from(store),
        })
      const session = (id: string) =>
        Session.from({
          accessToken: `access-${id}`,
          expiresAt: Date.now() + 3_600_000,
          refreshToken: `refresh-${id}`,
          user: { email: 'user@example.org', id: 'user' },
        })
      const other = make()
      const instance = make()
      await other.change({ signIn: true }).commit(session('0'))
      await instance.load()
      // A third context holds the lock, such as for a refresh, so the revocation of the replaced
      // session reads the store only after the sign-out empties it.
      let release = () => {}
      const holding = make().exclusive(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          }),
      )

      let signOut: Promise<unknown>
      if (read) {
        await other.change({ signIn: true }).commit(session('1'))
        signOut = instance.signOut()
        await expect
          .poll(async () =>
            JSON.stringify(await store.getItem('tempo-id:session')),
          )
          .not.toContain('refresh-1')
      } else {
        signOut = instance.signOut()
        await expect.poll(() => instance.get()).toBeUndefined()
        await other.change({ signIn: true }).commit(session('1'))
      }
      release()
      await Promise.all([holding, signOut])
      // The revocation of the replaced session runs in the background, so it takes the lock once more.
      await other.exclusive(() => Promise.resolve())

      expect(revoked.toSorted()).toEqual(['refresh-0', 'refresh-1'])
      expect(await store.getItem('tempo-id:session:unanswered')).toBeUndefined()
    })

  test("revokes the refresh token that a sign-in replaced once another instance's sign-out arrives, after the revocation read the store that it emptied", async () => {
    const revoked: string[] = []
    const store = Store.memory()
    // The messages to the instance that signs in, which arrive only at their delivery.
    const messages: (() => void)[] = []
    const make = (connect = store.connect) =>
      create({
        chainId: () => 1337,
        enabled: true,
        name: 'tempo-id:session',
        signOut: async (session, options) => {
          if (!session?.refreshToken) return
          revoked.push(session.refreshToken)
          await options?.onRevoked?.()
        },
        store: Store.from({ ...store, connect }),
      })
    const session = (id: string) =>
      Session.from({
        accessToken: `access-${id}`,
        expiresAt: Date.now() + 3_600_000,
        refreshToken: `refresh-${id}`,
        user: { email: 'user@example.org', id: 'user' },
      })
    const instance = make((name, listener) =>
      store.connect!(name, (data) => messages.push(() => listener(data))),
    )
    await instance.change({ signIn: true }).commit(session('0'))
    // Another instance holds the lock, such as for a refresh, so the revocation of the replaced
    // session reads the store only after the sign-out empties it.
    let release = () => {}
    const holding = make().exclusive(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    await instance.change({ signIn: true }).commit(session('1'))

    const signOut = make().signOut()
    await expect
      .poll(async () => JSON.stringify(await store.getItem('tempo-id:session')))
      .not.toContain('refresh-1')
    release()
    await Promise.all([holding, signOut])
    await instance.exclusive(() => Promise.resolve())
    const before = [...revoked]
    for (const deliver of messages) deliver()

    await expect.poll(() => instance.get()).toBeUndefined()
    await instance.exclusive(() => Promise.resolve())
    expect(before).toEqual(['refresh-1'])
    expect(revoked).toEqual(['refresh-1', 'refresh-0'])
  })

  test("revokes the refresh token that a reload dropped once another instance's sign-out arrives, which erased the session without a read of it", async () => {
    const revoked: string[] = []
    const store = Store.memory()
    const name = 'tempo-id:session'
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name,
      signOut: async (session, options) => {
        if (!session?.refreshToken) return
        revoked.push(session.refreshToken)
        await options?.onRevoked?.()
      },
      store,
    })
    await instance.change({ signIn: true }).commit(
      Session.from({
        accessToken: 'access-0',
        expiresAt: Date.now() + 3_600_000,
        refreshToken: 'refresh-0',
        user: { email: 'user@example.org', id: 'user' },
      }),
    )
    // Another instance's sign-out read the store before the sign-in here, and empties it after.
    await store.setItem(name, { state: {}, version: 0 })
    await instance.reload()
    await instance.exclusive(() => Promise.resolve())
    const before = [...revoked]
    const post = store.connect!(name, () => {})

    post({ at: Date.now(), cleanup: true, signOut: true })

    await expect.poll(() => revoked).toEqual(['refresh-0'])
    expect(before).toEqual([])
  })

  for (const [name, disconnected, expected] of [
    [
      'revokes its own refresh token before one that a reload dropped',
      false,
      ['refresh-1', 'refresh-0'],
    ],
    [
      'revokes no refresh token that a reload dropped, at a disconnection of the same user',
      true,
      [],
    ],
  ] as const)
    test(name, async () => {
      const revoked: string[] = []
      const store = Store.memory()
      const instance = create({
        chainId: () => 1337,
        enabled: true,
        name: 'tempo-id:session',
        signOut: async (session, options) => {
          if (!session?.refreshToken) return
          revoked.push(session.refreshToken)
          await options?.onRevoked?.()
        },
        store,
      })
      const session = (id: string) =>
        Session.from({
          accessToken: `access-${id}`,
          expiresAt: Date.now() + 3_600_000,
          refreshToken: `refresh-${id}`,
          user: { email: 'user@example.org', id: 'user' },
        })
      await instance.change({ signIn: true }).commit(session('0'))
      // Another context's sign-out empties the store, and its message never arrives.
      await store.setItem('tempo-id:session', { state: {}, version: 0 })
      await instance.reload()
      await instance.change({ signIn: true }).commit(session('1'))

      await instance.signOut(disconnected ? { revoked: 'refresh-1' } : {})
      // The revocation of the dropped session runs in the background, after the sign-out.
      await instance.exclusive(() => Promise.resolve())

      expect(revoked).toEqual(expected)
    })

  test("revokes no refresh token of a replaced session that another tab's logout ended before the sign-in, when a sign-out empties the store before the revocation reads it", async () => {
    const revoked: string[] = []
    const store = Store.memory()
    const name = 'tempo-id:remote-logout'
    const instance = create({
      chainId: () => 1337,
      enabled: true,
      name,
      signOut: async (session, options) => {
        if (!session?.refreshToken) return
        revoked.push(session.refreshToken)
        await options?.onRevoked?.()
      },
      store,
    })
    const session = (id: string) =>
      Session.from({
        accessToken: `access-${id}`,
        expiresAt: Date.now() + 3_600_000,
        refreshToken: `refresh-${id}`,
        user: { email: `${id}@example.org`, id },
      })
    await instance.change({ signIn: true }).commit(session('user_1'))
    // The instance holds its lock, so its adoption of the other tab's sign-out waits.
    let release = () => {}
    const holding = instance.exclusive(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const post = store.connect!(name, () => {})
    const message = { at: Date.now(), id: 'logout' }
    post({ ...message, everywhere: true, signOut: true })
    post({ ...message, answered: true, logout: true, signOut: false })
    // The store delivers each message in a later microtask.
    await new Promise((resolve) => setTimeout(resolve))
    expect(instance.get()?.refreshToken).toBe('refresh-user_1')
    await instance.change({ signIn: true }).commit(session('user_2'))

    const signOut = instance.signOut()
    await expect
      .poll(async () => JSON.stringify(await store.getItem(name)))
      .not.toContain('refresh-user_2')
    release()
    await Promise.all([holding, signOut])
    await instance.exclusive(() => Promise.resolve())

    expect(revoked).toMatchInlineSnapshot(`
      [
        "refresh-user_2",
      ]
    `)
  })

  // Each case signs in `users` in turn. A disconnection of `disconnected` then signs out, before a
  // revocation of a replaced session's refresh token runs.
  const disconnections: [
    name: string,
    options: { disconnected: string; users: string[] },
    expected: string[],
  ][] = [
    [
      'no refresh token that the same user replaced',
      { disconnected: 'refresh-1', users: ['user_1', 'user_1'] },
      [],
    ],
    [
      'the refresh token that another user replaced',
      { disconnected: 'refresh-1', users: ['user_1', 'user_2'] },
      ['refresh-0'],
    ],
    [
      'no refresh token that the same user replaced twice',
      { disconnected: 'refresh-2', users: ['user_1', 'user_1', 'user_1'] },
      [],
    ],
    [
      'only the refresh token of a sign-in during the disconnection',
      { disconnected: 'refresh-0', users: ['user_1', 'user_1'] },
      ['refresh-1'],
    ],
    [
      'each refresh token of two sign-ins during the disconnection',
      { disconnected: 'refresh-0', users: ['user_1', 'user_1', 'user_1'] },
      ['refresh-1', 'refresh-2'],
    ],
  ]
  for (const [name, { disconnected, users }, expected] of disconnections)
    test(`revokes ${name}, at a sign-out for a disconnection`, async () => {
      const revoked: string[] = []
      const store = Store.memory()
      const make = () =>
        create({
          chainId: () => 1337,
          enabled: true,
          name: 'tempo-id:session',
          signOut: async (session, options) => {
            if (!session?.refreshToken) return
            revoked.push(session.refreshToken)
            await options?.onRevoked?.()
          },
          store,
        })
      const session = (id: string, refreshToken: string) =>
        Session.from({
          accessToken: `access-${refreshToken}`,
          expiresAt: Date.now() + 3_600_000,
          refreshToken,
          user: { email: `${id}@example.org`, id },
        })
      const instance = make()
      await instance
        .change({ signIn: true })
        .commit(session(users[0]!, 'refresh-0'))
      let release = () => {}
      const holding = make().exclusive(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          }),
      )
      for (const [index, user] of users.slice(1).entries())
        await instance
          .change({ signIn: true })
          .commit(session(user, `refresh-${index + 1}`))

      // The disconnection revoked the user's tokens so far, as `connection.disconnect` reports.
      const signOut = instance.signOut({ revoked: disconnected })
      await expect
        .poll(async () =>
          JSON.stringify(await store.getItem('tempo-id:session')),
        )
        .not.toContain('refresh-')
      release()
      await Promise.all([holding, signOut])
      await instance.exclusive(() => Promise.resolve())

      expect(revoked.sort()).toEqual(expected)
    })
})

describe('toChain', () => {
  const accessKeyA = {
    account: '0x1',
    chainId: 4217,
    keyAuthorization: { keyId: '0xa' },
  } as never
  const accessKeyB = {
    account: '0x1',
    chainId: 42431,
    keyAuthorization: { keyId: '0xb' },
  } as never
  const base = Session.from({
    accessToken: 'a',
    expiresAt: 1,
    refreshToken: 'r',
    user: { email: 'tempo-id-test@example.org', id: 'user_1' },
  })
  const account = { address: '0x1' } as never

  test('returns the session itself when its access key is on the chain', () => {
    const session = {
      ...base,
      accessKey: accessKeyA,
      accessKeys: [accessKeyB],
      account,
    }

    expect(toChain(session, { chainId: 4217 })).toBe(session)
  })

  test('returns the session itself without an access key', () => {
    const session = { ...base, account }

    expect(toChain(session, { chainId: 42431 })).toBe(session)
  })

  test('selects the access key on the chain, keeps the other in `accessKeys`, and drops the account', () => {
    const session = {
      ...base,
      accessKey: accessKeyA,
      accessKeys: [accessKeyB],
      account,
    }

    expect(toChain(session, { chainId: 42431 })).toEqual({
      ...base,
      accessKey: accessKeyB,
      accessKeys: [accessKeyA],
    })
  })

  test('moves the access key to `accessKeys` on a chain without one, and drops the account', () => {
    const session = { ...base, accessKey: accessKeyA, account }

    expect(toChain(session, { chainId: 42431 })).toEqual({
      ...base,
      accessKeys: [accessKeyA],
    })
  })

  test('keeps one copy of an access key that a saved session holds in both `accessKey` and `accessKeys`', () => {
    // A copy that the store returns, so an identity check does not find it.
    const session = {
      ...base,
      accessKey: accessKeyA,
      accessKeys: [structuredClone(accessKeyA)],
    }

    const moved = toChain(session, { chainId: 42431 })

    expect({
      accessKey: moved.accessKey?.chainId,
      accessKeys: moved.accessKeys?.map((entry) => entry.chainId),
    }).toMatchInlineSnapshot(`
      {
        "accessKey": undefined,
        "accessKeys": [
          4217,
        ],
      }
    `)
  })
})
