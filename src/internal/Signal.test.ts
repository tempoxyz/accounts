/**
 * Tests the end of a wait at the abort of its signal.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Signal from './Signal.js'

describe('abortable', () => {
  test('rejects with the reason of an aborted signal, and handles a later rejection of the value', async () => {
    const unhandled: unknown[] = []
    const record = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', record)

    const error = await Signal.abortable(
      Promise.reject(new Error('The store is offline.')),
      { signal: AbortSignal.abort(new Error('The request timed out.')) },
    ).catch((error: unknown) => error)
    // Node reports an unhandled rejection after the microtasks of the current turn.
    await new Promise((resolve) => setImmediate(resolve))
    process.off('unhandledRejection', record)

    expect({ error, unhandled }).toMatchInlineSnapshot(`
      {
        "error": [Error: The request timed out.],
        "unhandled": [],
      }
    `)
  })
})
