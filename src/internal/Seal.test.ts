/**
 * Tests `Seal`, which `accounts/internal` exports: a sealed value opens only under the secret and
 * the context that sealed it, and unchanged.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Seal from './Seal.js'

const secret = 'a'.repeat(Seal.minLength)

describe('open', () => {
  test('returns the value under the same secret and context, and undefined under another, or for a changed value', async () => {
    const sealed = await Seal.seal(
      { returnTo: '/notes', state: 'state-1' },
      { context: 'state-1', secret },
    )
    const changed = `${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'AB' : 'AA'}`

    const results = await Promise.all([
      Seal.open(sealed, { context: 'state-1', secret }),
      Seal.open(sealed, { context: 'state-2', secret }),
      Seal.open(sealed, { context: 'state-1', secret: 'b'.repeat(32) }),
      Seal.open(changed, { context: 'state-1', secret }),
      Seal.open('not sealed', { context: 'state-1', secret }),
    ])

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "returnTo": "/notes",
          "state": "state-1",
        },
        undefined,
        undefined,
        undefined,
        undefined,
      ]
    `)
  })
})
