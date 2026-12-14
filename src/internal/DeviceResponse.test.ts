/**
 * Tests the response fields each device operation requires.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import type { RequestError } from '../Accounts.js'
import * as DeviceResponse from './DeviceResponse.js'

describe('check', () => {
  const fields = ['device_code', 'user_code', 'verification_uri']
  test('reports malformed and incomplete responses with their HTTP status', () => {
    const errors = [null, { device_code: 'code' }].map((code) => {
      try {
        DeviceResponse.check(code, { fields, status: 201 })
      } catch (error) {
        const { code, status, message } = error as RequestError
        return { code, status, message }
      }
      return undefined
    })

    expect(errors).toMatchInlineSnapshot(`
      [
        {
          "code": "server_error",
          "message": "Invalid response: the code response holds no \`device_code\`, \`user_code\`, \`verification_uri\`, \`expires_in\`. Check the instance's \`url\`, then retry the request.",
          "status": 201,
        },
        {
          "code": "server_error",
          "message": "Invalid response: the code response holds no \`user_code\`, \`verification_uri\`, \`expires_in\`. Check the instance's \`url\`, then retry the request.",
          "status": 201,
        },
      ]
    `)
  })

  test('accepts a code without the optional complete URI or interval', () => {
    expect(
      DeviceResponse.check(
        {
          device_code: 'code',
          expires_in: 60,
          user_code: 'user',
          verification_uri: 'https://example.com',
        },
        { fields, status: 200 },
      ),
    ).toMatchInlineSnapshot(`undefined`)
  })
})
