/**
 * Tests the polling interval of a device authorization response.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as DeviceCode from './DeviceCode.js'

describe('interval', () => {
  test('uses the default for a missing or invalid interval', () => {
    expect([undefined, 0, -1, NaN, '3'].map(DeviceCode.interval))
      .toMatchInlineSnapshot(`
      [
        5,
        5,
        5,
        5,
        5,
      ]
    `)
  })

  test('preserves the interval of the response', () => {
    expect(DeviceCode.interval(7.5)).toMatchInlineSnapshot(`7.5`)
  })
})
