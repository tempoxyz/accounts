/**
 * Runs the wait of the dialog's preload for the page's mount against a session whose reads and
 * authorizations the test starts and ends.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Mount from './Mount.js'

describe('settled', () => {
  test('resolves after the page rendered, without a read or an authorization', async () => {
    const events: string[] = []
    const record = <value>(event: string, value: value) => {
      events.push(event)
      return Promise.resolve(value)
    }

    await Mount.settled(
      {
        reads: () => record('reads', false),
        settled: () => record('settled', false),
      },
      {
        rendered: () => record('rendered', undefined),
        tick: () => record('tick', undefined),
      },
    )

    expect(events).toMatchInlineSnapshot(`
      [
        "rendered",
        "reads",
        "settled",
      ]
    `)
  })

  test('waits for an authorization that the page starts after its first read ends', async () => {
    // The page's first `session.get` runs at the idle main thread. At the next task, the page
    // starts a `session.get` with `reauthorize`, whose authorization runs.
    const events: string[] = []
    const record = <value>(event: string, value: value) => {
      events.push(event)
      return Promise.resolve(value)
    }
    let authorizations = 0
    let reads = 1
    let ticks = 0

    await Mount.settled(
      {
        reads() {
          const read = reads > 0
          reads = 0
          return record(`reads ${read}`, read)
        },
        settled() {
          const authorized = authorizations > 0
          authorizations = 0
          return record(`settled ${authorized}`, authorized)
        },
      },
      {
        rendered: () => record('rendered', undefined),
        tick() {
          ticks++
          if (ticks === 1) {
            authorizations = 1
            reads = 1
          }
          return record('tick', undefined)
        },
      },
    )

    expect(events).toMatchInlineSnapshot(`
      [
        "rendered",
        "reads true",
        "settled false",
        "tick",
        "reads true",
        "settled true",
        "tick",
        "reads false",
        "settled false",
      ]
    `)
  })
})
