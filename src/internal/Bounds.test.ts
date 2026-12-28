/**
 * Tests which access keys each page of Tempo ID refuses for their missing bounds, and the reason
 * that each refusal names.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Bounds from './Bounds.js'

describe('refusal', () => {
  const limits = [{ limit: '10', token: 'ousd' }] as const

  /** Returns the reason, the field, and the status of the refusal, or `undefined` without one. */
  function refused(accessKey: Parameters<typeof Bounds.refusal>[0]) {
    const refusal = Bounds.refusal(accessKey)
    return refusal && `${refusal.reason} ${refusal.field} ${refusal.status}`
  }

  test('names the missing limits', () => {
    expect(refused({ expiry: '1d' })).toMatchInlineSnapshot(
      `"missing_permissions accessKey.limits 0"`,
    )
    // JSON holds an absent list as `null`, which the type refuses.
    const parsed = JSON.parse('{ "expiry": "1d", "limits": null }')
    expect(refused(parsed)).toMatchInlineSnapshot(
      `"missing_permissions accessKey.limits 0"`,
    )
  })

  test('names the scopes of an access key that makes any call', () => {
    expect(refused({ limits, scopes: 'any' })).toMatchInlineSnapshot(
      `"missing_permissions accessKey.scopes 0"`,
    )
  })

  test('names the expiry of an access key that never expires', () => {
    expect(refused({ expiry: false, limits })).toMatchInlineSnapshot(
      `"invalid_expiry accessKey.expiry 0"`,
    )
    expect(refused({ expiry: 0, limits })).toMatchInlineSnapshot(
      `"invalid_expiry accessKey.expiry 0"`,
    )
  })

  test('returns no refusal for an access key with limits, with or without an expiry', () => {
    expect(refused({ limits })).toMatchInlineSnapshot(`undefined`)
    expect(refused({ expiry: '1d', limits })).toMatchInlineSnapshot(`undefined`)
  })
})
