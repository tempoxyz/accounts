/** Tests the sign-out generation and overlapping calls. @module */
import { describe, expect, test } from 'vite-plus/test'
import { createActor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import { machines } from './SignOut.js'

describe('machines.signOut', () => {
  test('keeps the generation unavailable until every call settles', () => {
    const actor = createActor(machines.signOut).start()
    const version = () => machines.version(actor.getSnapshot())
    const versions = [version()]
    for (const type of [
      'signOut.start',
      'signOut.start',
      'signOut.finish',
      'signOut.finish',
    ] as const) {
      actor.send({ type })
      versions.push(version())
    }
    expect(versions).toMatchInlineSnapshot(`
      [
        0,
        undefined,
        undefined,
        undefined,
        2,
      ]
    `)
  })

  test('handles both events and agrees with the pending count on every path', () => {
    type Event = machines.signOut.Event
    const events = {
      'signOut.finish': { type: 'signOut.finish' },
      'signOut.start': { type: 'signOut.start' },
    } satisfies Record<Event['type'], Event>
    const paths = getShortestPaths(machines.signOut, {
      events: (snapshot) =>
        Object.values(events).filter((event) => snapshot.can(event)),
      serializeState: (snapshot) => JSON.stringify(snapshot.value),
    })
    expect(
      paths.map(({ state }) => ({
        events: Object.values(events)
          .filter((event) => state.can(event))
          .map((event) => event.type),
        pending: state.context.pending > 0,
        state: state.value,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "events": [
            "signOut.start",
          ],
          "pending": false,
          "state": "idle",
        },
        {
          "events": [
            "signOut.finish",
            "signOut.start",
          ],
          "pending": true,
          "state": "pending",
        },
      ]
    `)
  })
})
