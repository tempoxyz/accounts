/**
 * Tests the parse of the `Cookie` header of the `backend` and `siwe` plugins' routes.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as BackendCookie from './BackendCookie.js'

/** Returns a request with the `Cookie` header `cookie`. */
function request(cookie: string) {
  return new Request('https://app.example', { headers: { cookie } })
}

describe('BackendCookie.get', () => {
  test('reads a name that SP and HTAB surround', () => {
    expect(
      BackendCookie.get(request('a=b;\t__Host-tempo-id.sid=own ;c=d'), {
        name: BackendCookie.names.session,
      }),
    ).toMatchInlineSnapshot(`"own"`)
  })

  test('reads no name that starts with other whitespace, such as U+00A0', () => {
    const session = (prefix: string) =>
      BackendCookie.get(
        request(`${prefix}__Host-tempo-id.sid=other; __Host-tempo-id.sid=own`),
        { name: BackendCookie.names.session },
      )

    expect({
      formFeed: session('\f'),
      noBreakSpace: session('\u00a0'),
      verticalTab: session('\v'),
    }).toMatchInlineSnapshot(`
      {
        "formFeed": "own",
        "noBreakSpace": "own",
        "verticalTab": "own",
      }
    `)
  })

  test('reads no name that starts with U+00A0 under a scope', () => {
    expect(
      BackendCookie.get(request('\u00a0__Host-tempo-console.sid=other'), {
        name: BackendCookie.names.session,
        scope: { prefix: 'tempo-console' },
      }),
    ).toMatchInlineSnapshot(`undefined`)
  })
})

describe('BackendCookie.list', () => {
  test('lists only the names that start with the prefix after SP and HTAB', () => {
    expect(
      BackendCookie.list(
        request(
          '\u00a0__Host-tempo-id.pending.other=1; \t__Host-tempo-id.pending.own=2; \v__Host-tempo-id.pending.tab=3',
        ),
        { prefix: BackendCookie.pendingPrefix },
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          "__Host-tempo-id.pending.own",
          "2",
        ],
      ]
    `)
  })
})
