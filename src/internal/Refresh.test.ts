/**
 * Tests the browser's network hint for refresh attempts.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Refresh from './Refresh.js'

describe('offline', () => {
  test('skips only a fresh attempt with the default fetch in an offline browser', () => {
    const fresh = { online: false, sent: false }

    expect({
      adapter: Refresh.offline({ fetch: fetch.bind(globalThis) }, fresh),
      browser: Refresh.offline({}, fresh),
      recovery: Refresh.offline({}, { online: false, sent: true }),
      unknown: Refresh.offline({}, { online: undefined, sent: false }),
    }).toMatchInlineSnapshot(`
      {
        "adapter": false,
        "browser": true,
        "recovery": false,
        "unknown": false,
      }
    `)
  })
})
