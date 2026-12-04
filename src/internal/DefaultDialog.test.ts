/**
 * Tests {@link machines.signIn} in {@link DefaultDialog}.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import { createActor, fromCallback } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import { machines } from './DefaultDialog.js'

describe('machines.signIn', () => {
  const userA = 'user_a'
  const userB = 'user_b'

  test('hands off when the chunk loads without being overtaken and does not close the popup', () => {
    const closed: string[] = []
    const actor = createActor(
      machines.signIn.provide({
        actions: { close: () => closed.push('close') },
      }),
    ).start()

    actor.send({ subject: userA, type: 'restore.settled' })
    actor.send({ subject: userA, type: 'session.signedIn' })
    actor.send({ closed: false, overtaken: false, type: 'chunk.loaded' })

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

    actor.send({ subject: userB, type: 'session.signedIn' })
    expect(actor.getSnapshot().value).toEqual({ waiting: 'restoring' })
    expect(closed).toEqual([])

    actor.send({ subject: userA, type: 'restore.settled' })
    actor.send({ subject: userB, type: 'session.signedIn' })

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

  test('cancels and closes the popup on sign-out, abort, popup close, load failure, or overtaken load', () => {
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
      closedOnLoad: runCase({
        closed: true,
        overtaken: false,
        type: 'chunk.loaded',
      }),
      failed: runCase({ type: 'chunk.failed' }),
      overtaken: runCase({
        closed: true,
        overtaken: true,
        type: 'chunk.loaded',
      }),
      popupClosed: runCase({ type: 'popup.closed' }),
      replaced: runCase({ type: 'replace' }),
      signedOut: runCase({ type: 'session.signedOut' }),
    }).toMatchInlineSnapshot(`
      {
        "abort": {
          "closed": 1,
          "failure": "aborted",
          "handed": false,
          "value": "cancelled",
        },
        "closedOnLoad": {
          "closed": 1,
          "failure": "closed",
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
        "popupClosed": {
          "closed": 1,
          "failure": "closed",
          "handed": false,
          "value": "cancelled",
        },
        "replaced": {
          "closed": 1,
          "failure": "replaced",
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

  test('cancels immediately when the invoked popup actor reports the reserved window closed', () => {
    let stopped = false
    const actor = createActor(
      machines.signIn.provide({
        actors: {
          popup: fromCallback<machines.signIn.Event>((args) => {
            args.sendBack({ type: 'popup.closed' })
            return () => {
              stopped = true
            }
          }),
        },
      }),
    ).start()

    const snapshot = actor.getSnapshot()
    expect({
      done: machines.done(snapshot),
      failure: machines.failure(snapshot),
      stopped,
      value: snapshot.value,
    }).toMatchInlineSnapshot(`
      {
        "done": true,
        "failure": "closed",
        "stopped": true,
        "value": "cancelled",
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
              { closed: false, overtaken: false, type: 'chunk.loaded' },
              { closed: true, overtaken: false, type: 'chunk.loaded' },
              { closed: false, overtaken: true, type: 'chunk.loaded' },
            ],
      'popup.closed': (state) =>
        machines.done(state) ? [] : [{ type: 'popup.closed' }],
      replace: (state) => (machines.done(state) ? [] : [{ type: 'replace' }]),
      'restore.settled': (state) =>
        state.matches({ waiting: 'restoring' })
          ? [
              { subject: undefined, type: 'restore.settled' },
              { subject: userA, type: 'restore.settled' },
            ]
          : [],
      'session.signedIn': (state) =>
        state.matches({ waiting: 'settled' })
          ? [
              { subject: userA, type: 'session.signedIn' },
              { subject: userB, type: 'session.signedIn' },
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
          held: state.context.held ?? null,
          settled: state.context.settled,
          value: state.value,
        }),
    })

    const reached = [
      ...new Set(
        paths.map((path) =>
          typeof path.state.value === 'string'
            ? path.state.value
            : `waiting.${path.state.value.waiting}`,
        ),
      ),
    ].sort()
    expect(reached).toMatchInlineSnapshot(`
      [
        "cancelled",
        "handed",
        "waiting.restoring",
        "waiting.settled",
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
      if (state.matches({ waiting: 'restoring' })) {
        expect(state.context.held).toBeUndefined()
        expect(state.context.settled).toBe(false)
      }
      if (state.matches({ waiting: 'settled' }))
        expect(state.context.settled).toBe(true)
    }
  })
})
