/**
 * Tests which access keys each page of Tempo ID refuses for their missing bounds, and the reason
 * that each refusal names.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Bounds from './Bounds.js'

describe('refusal', () => {
  const limits = [{ limit: '10', token: 'ousd' }] as const

  test.each([
    { accessKey: {}, expected: 'missing_permissions accessKey.limits 0' },
    {
      accessKey: { limits, scopes: 'any' as const },
      expected: 'missing_permissions accessKey.scopes 0',
    },
    {
      accessKey: { expiry: false as const, limits },
      expected: 'invalid_expiry accessKey.expiry 0',
    },
    {
      accessKey: { expiry: 0, limits },
      expected: 'invalid_expiry accessKey.expiry 0',
    },
    { accessKey: { limits }, expected: undefined },
    { accessKey: { expiry: '1d' as const, limits }, expected: undefined },
  ])('returns $expected for $accessKey', ({ accessKey, expected }) => {
    const refusal = Bounds.refusal(accessKey)

    expect(
      refusal && `${refusal.reason} ${refusal.field} ${refusal.status}`,
    ).toBe(expected)
  })
})
