/**
 * Tests which members of a request's `init` its copy holds.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Init from './Init.js'

describe('membersOf', () => {
  test('reads the members of a session manager from inherited and non-enumerable getters once, and only for one', () => {
    const reads: string[] = []
    const getter = (key: string) => ({
      get() {
        reads.push(key)
        return key
      },
    })
    const init = Object.create(
      Object.defineProperty({}, 'context', getter('context')) as object,
      {
        onReceipt: getter('onReceipt'),
        orderChallenges: getter('orderChallenges'),
      },
    ) as RequestInit

    expect(Init.membersOf(init)).toMatchInlineSnapshot(`{}`)
    expect(reads).toMatchInlineSnapshot(`[]`)
    expect(Init.membersOf(init, { session: true })).toMatchInlineSnapshot(`
      {
        "context": "context",
        "onReceipt": "onReceipt",
        "orderChallenges": "orderChallenges",
      }
    `)
    expect(reads).toMatchInlineSnapshot(`
      [
        "context",
        "onReceipt",
        "orderChallenges",
      ]
    `)
  })
})
