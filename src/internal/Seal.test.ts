/**
 * Tests `Seal`, which `accounts/internal` exports: a sealed value opens only under the secret and
 * the context that sealed it, and unchanged.
 * @module
 */
import { Base64 } from 'ox'
import { describe, expect, test } from 'vite-plus/test'
import * as Seal from './Seal.js'

const secret = 'a'.repeat(Seal.minLength)

describe('open', () => {
  test('returns the value under the same secret and context, and undefined under another, or for a changed value', async () => {
    const sealed = await Seal.seal(
      { returnTo: '/notes', state: 'state-1' },
      { context: 'state-1', secret },
    )
    const bytes = Uint8Array.from(Base64.toBytes(sealed))
    bytes[bytes.length - 1]! ^= 1
    const changed = Base64.fromBytes(bytes, { pad: false, url: true })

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

describe('seal', () => {
  test('throws for a secret below Seal.minLength, such as an unset variable read as a string', async () => {
    const refusals = await Promise.all(
      ['', 'undefined', 'a'.repeat(Seal.minLength - 1)].map((short) =>
        Seal.seal({}, { context: 'state-1', secret: short }).catch(
          (error: Error) => error.message,
        ),
      ),
    )

    expect(refusals).toMatchInlineSnapshot(`
      [
        "Invalid \`secret\`: it holds 0 characters, below 32. Use at least 32 random characters, such as from \`openssl rand -base64 32\`.",
        "Invalid \`secret\`: it holds 9 characters, below 32. Use at least 32 random characters, such as from \`openssl rand -base64 32\`.",
        "Invalid \`secret\`: it holds 31 characters, below 32. Use at least 32 random characters, such as from \`openssl rand -base64 32\`.",
      ]
    `)
  })
})
