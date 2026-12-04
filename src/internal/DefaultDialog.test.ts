/**
 * Tests {@link machines.signIn} in {@link DefaultDialog}.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import { createActor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Session from '../Session.js'
import { machines } from './DefaultDialog.js'

describe('machines.signIn', () => {
  const userA = Session.from({
    accessToken: 'token-a',
    expiresAt: 100,
    refreshToken: 'refresh-a',
    user: { email: 'tempo-id-test+a@example.org', id: 'user_a' },
  })
  const userAUpdated = Session.from({
    ...userA,
    accessToken: 'token-a-2',
    expiresAt: 200,
  })
  const userB = Session.from({
    accessToken: 'token-b',
    expiresAt: 100,
    refreshToken: 'refresh-b',
    user: { email: 'tempo-id-test+b@example.org', id: 'user_b' },
  })

  test('hands off when the chunk loads without being overtaken and does not close the popup', () => {
    const closed: string[] = []
    const actor = createActor(
      machines.signIn.provide({
        actions: { close: () => closed.push('close') },
      }),
    ).start()

    actor.send({ session: userA, type: 'restore.settled' })
    actor.send({ session: userAUpdated, type: 'session.signedIn' })
    actor.send({ overtaken: false, type: 'chunk.loaded' })

    const snapshot = actor.getSnapshot()
    expect({
      closed,
      done: machines.done(snapshot),
      failure: machines.failure(snapshot),
      handed: machines.handed(snapshot),
      value: snapshot.value,
    }).toMatchInlineSnapshot(`
      {
        "closed": [],
        "done": true,
        "failure": undefined,
        "handed": true,
        "value": "handed",
      }
    `)
  })

  test('ignores another sign-in while startup restore is still pending, then cancels once settled for a different user', () => {
    const closed: string[] = []
    const actor = createActor(
      machines.signIn.provide({
        actions: { close: () => closed.push('close') },
      }),
    ).start()

    actor.send({ session: userB, type: 'session.signedIn' })
    expect(actor.getSnapshot().value).toBe('restoring')
    expect(closed).toEqual([])

    actor.send({ session: userA, type: 'restore.settled' })
    actor.send({ session: userB, type: 'session.signedIn' })

    const snapshot = actor.getSnapshot()
    expect({
      closed,
      done: machines.done(snapshot),
      failure: machines.failure(snapshot),
      handed: machines.handed(snapshot),
      value: snapshot.value,
    }).toMatchInlineSnapshot(`
      {
        "closed": [
          "close",
        ],
        "done": true,
        "failure": "superseded",
        "handed": false,
        "value": "cancelled",
      }
    `)
  })

  test('cancels and closes the popup on sign-out, abort, load failure, or overtaken load', () => {
    const runCase = (event: machines.signIn.Event) => {
      const closed: string[] = []
      const actor = createActor(
        machines.signIn.provide({
          actions: { close: () => closed.push('close') },
        }),
      ).start()
      actor.send(event)
      const snapshot = actor.getSnapshot()
      return {
        closed: closed.length,
        failure: machines.failure(snapshot),
        handed: machines.handed(snapshot),
        value: snapshot.value,
      }
    }

    expect({
      abort: runCase({ type: 'abort' }),
      failed: runCase({ type: 'chunk.failed' }),
      overtaken: runCase({ overtaken: true, type: 'chunk.loaded' }),
      signedOut: runCase({ type: 'session.signedOut' }),
    }).toMatchInlineSnapshot(`
      {
        "abort": {
          "closed": 1,
          "failure": "aborted",
          "handed": false,
          "value": "cancelled",
        },
        "failed": {
          "closed": 1,
          "failure": "failed",
          "handed": false,
          "value": "cancelled",
        },
        "overtaken": {
          "closed": 1,
          "failure": "superseded",
          "handed": false,
          "value": "cancelled",
        },
        "signedOut": {
          "closed": 1,
          "failure": "superseded",
          "handed": false,
          "value": "cancelled",
        },
      }
    `)
  })

  test('covers every reachable state and event type along shortest paths', () => {
    type Offer = (state: machines.signIn.Snapshot) => machines.signIn.Event[]
    const events: Record<machines.signIn.Event['type'], Offer> = {
      abort: (state) => (machines.done(state) ? [] : [{ type: 'abort' }]),
      'chunk.failed': (state) =>
        machines.done(state) ? [] : [{ type: 'chunk.failed' }],
      'chunk.loaded': (state) =>
        machines.done(state)
          ? []
          : [
              { overtaken: false, type: 'chunk.loaded' },
              { overtaken: true, type: 'chunk.loaded' },
            ],
      'restore.settled': (state) =>
        state.matches('restoring')
          ? [
              { session: undefined, type: 'restore.settled' },
              { session: userA, type: 'restore.settled' },
            ]
          : [],
      'session.signedIn': (state) =>
        state.matches('settled')
          ? [
              { session: userAUpdated, type: 'session.signedIn' },
              { session: userB, type: 'session.signedIn' },
            ]
          : [],
      'session.signedOut': (state) =>
        machines.done(state) ? [] : [{ type: 'session.signedOut' }],
    }

    const paths = getShortestPaths(machines.signIn, {
      events: (state) => Object.values(events).flatMap((offer) => offer(state)),
      serializeState: (state) =>
        JSON.stringify({
          failure: state.context.failure,
          held: state.context.held ? Session.subject(state.context.held) : null,
          value: state.value,
        }),
    })

    const reached = [...new Set(paths.map((path) => path.state.value))].sort()
    expect(reached).toMatchInlineSnapshot(`
      [
        "cancelled",
        "handed",
        "restoring",
        "settled",
      ]
    `)

    const handled = new Set(
      paths.flatMap((path) =>
        Object.entries(events).flatMap(([type, offer]) =>
          offer(path.state)
            .filter((event) => path.state.can(event))
            .map(() => type),
        ),
      ),
    )
    expect([...handled].sort()).toEqual(Object.keys(events).sort())

    for (const path of paths) {
      const { state } = path
      if (state.matches('cancelled'))
        expect(machines.failure(state)).toBeDefined()
      else expect(machines.failure(state)).toBeUndefined()
      if (state.matches('restoring')) expect(state.context.held).toBeUndefined()
    }
  })
})
