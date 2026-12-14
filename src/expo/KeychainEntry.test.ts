/**
 * Exercises the entry's write, installation, restoration, and recovery paths without a keychain.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import { createActor, fromPromise, toPromise } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as KeychainEntry from './KeychainEntry.js'

describe('machines.entry', () => {
  const events = {
    'cleanup.resume': { type: 'cleanup.resume' },
    'install.start': { type: 'install.start' },
    'read.start': { type: 'read.start' },
    'write.start': { type: 'write.start' },
  } as const satisfies Record<
    KeychainEntry.machines.entry.Event['type'],
    KeychainEntry.machines.entry.Event
  >

  test('accepts each entry operation only at the ready state', () => {
    const paths = getShortestPaths(KeychainEntry.machines.entry, {
      events: (state) => (state.matches('ready') ? Object.values(events) : []),
    })
    expect(
      paths.map(({ state }) => [
        state.value,
        Object.values(events).filter((event) => state.can(event)).length,
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "ready",
          4,
        ],
        [
          "retiring",
          0,
        ],
        [
          "reserving",
          0,
        ],
        [
          "opening",
          0,
        ],
        [
          "publishing",
          0,
        ],
      ]
    `)
  })

  test('runs only the effects of each path, in commit order', async () => {
    const paths: string[][] = []
    for (const event of Object.values(events)) {
      const calls: string[] = []
      const record = (step: string) => () => {
        calls.push(step)
        return Promise.resolve()
      }
      const actor = createActor(
        KeychainEntry.machines.entry.provide({
          actors: {
            reserve: fromPromise(record('reserve')),
            install: fromPromise(record('install')),
            publish: fromPromise(record('publish')),
            retire: fromPromise(record('retire')),
            open: fromPromise<KeychainEntry.machines.entry.Context['material']>(
              () => {
                calls.push('open')
                return Promise.resolve([])
              },
            ),
          },
        }),
      ).start()
      const finished = toPromise(actor)
      actor.send(event)
      await finished
      calls.push(String(actor.getSnapshot().value))
      paths.push(calls)
    }
    expect(paths).toMatchInlineSnapshot(`
      [
        [
          "retire",
          "complete",
        ],
        [
          "reserve",
          "install",
          "publish",
          "retire",
          "complete",
        ],
        [
          "open",
          "readable",
        ],
        [
          "publish",
          "retire",
          "complete",
        ],
      ]
    `)
  })

  test('keeps the accessible slots on a partial read', async () => {
    const actor = createActor(
      KeychainEntry.machines.entry.provide({
        actors: {
          open: fromPromise<KeychainEntry.machines.entry.Context['material']>(
            () =>
              Promise.resolve([
                ['a', 'available'],
                ['b', undefined],
              ] as const),
          ),
        },
      }),
    ).start()
    const finished = toPromise(actor)
    actor.send({ type: 'read.start' })
    await finished
    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"locked"`)
    expect(actor.getSnapshot().output).toMatchInlineSnapshot(`
      [
        [
          "a",
          "available",
        ],
        [
          "b",
          undefined,
        ],
      ]
    `)
  })
})
