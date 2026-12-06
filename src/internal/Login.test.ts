/**
 * Tests the server's answer to a signed-out page request of a first-party app on Tempo ID's site, and
 * the URL of Tempo ID's sign-in.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Login from './Login.js'

/** The headers of a browser's top-level navigation. */
const navigation = {
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
}

describe('Login.redirect', () => {
  test.each([
    [
      'a navigation without a hint cookie',
      'GET',
      navigation,
      'theme=dark',
      true,
    ],
    ['a navigation without cookies', 'GET', navigation, undefined, true],
    [
      "a browser's navigation without fetch metadata",
      'GET',
      {},
      undefined,
      true,
    ],
    [
      'a navigation with a cookie whose name ends with the presence mark',
      'GET',
      navigation,
      'my-tempo-id-signed-in=x',
      true,
    ],
    [
      'a navigation with the presence mark',
      'GET',
      navigation,
      'tempo-id-signed-in=x',
      false,
    ],
    [
      'a navigation with the account hint',
      'GET',
      navigation,
      'theme=dark; tempo-id-account=0x01',
      false,
    ],
    [
      "an app's dialog in a frame",
      'GET',
      { ...navigation, 'sec-fetch-dest': 'iframe' },
      undefined,
      false,
    ],
    [
      "a page's fetch",
      'GET',
      { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' },
      undefined,
      false,
    ],
    ['a form post', 'POST', navigation, undefined, false],
  ] as const)('%s redirects: %s', (_, method, headers, cookie, redirects) => {
    const request = new Request('https://wallet.tempo.xyz/activity?tab=1', {
      headers: { ...headers, ...(cookie ? { cookie } : {}) },
      method,
    })

    expect(Login.redirect(request) !== undefined).toBe(redirects)
  })

  test('returns an uncached redirect to the handoff, which returns to the page', () => {
    const request = new Request('https://wallet.tempo.xyz/activity?tab=1', {
      headers: navigation,
    })

    const response = Login.redirect(request)

    expect({
      cacheControl: response?.headers.get('cache-control'),
      location: response?.headers.get('location'),
      status: response?.status,
    }).toMatchInlineSnapshot(`
      {
        "cacheControl": "no-store",
        "location": "https://id.tempo.xyz/i/session/handoff?return_to=https%3A%2F%2Fwallet.tempo.xyz%2Factivity%3Ftab%3D1",
        "status": 302,
      }
    `)
  })

  test.each([
    ['localhost', 'http://localhost:8787/activity', undefined],
    ['a page on `http:`', 'http://wallet.tempo.xyz/activity', undefined],
    [
      'a Tempo ID on `http:`',
      'https://wallet.example.org/activity',
      'http://id.example.org',
    ],
    [
      'a sibling under a public suffix',
      'https://wallet.other.co.uk/activity',
      'https://id.example.co.uk',
    ],
    [
      'the parent of a two-label issuer',
      'https://wallet.example.org/activity',
      'https://example.org',
    ],
  ])('passes a request that reads no hint cookie: %s', (_, page, url) => {
    const request = new Request(page, { headers: navigation })

    expect(Login.redirect(request, { url })).toMatchInlineSnapshot(`undefined`)
  })

  test('redirects a request to the account hint domain itself', () => {
    const request = new Request('https://example.co.uk/activity', {
      headers: navigation,
    })

    expect(
      Login.redirect(request, { url: 'https://id.example.co.uk' })?.status,
    ).toMatchInlineSnapshot(`302`)
  })

  test("returns to `returnTo` at `url`'s Tempo ID", () => {
    const request = new Request('https://wallet.example.org/activity', {
      headers: navigation,
    })

    const response = Login.redirect(request, {
      returnTo: 'https://wallet.tempo.xyz/activity',
      url: 'https://id.example.org',
    })

    expect(response?.headers.get('location')).toMatchInlineSnapshot(
      `"https://id.example.org/i/session/handoff?return_to=https%3A%2F%2Fwallet.tempo.xyz%2Factivity"`,
    )
  })
})
