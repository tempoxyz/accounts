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
  test('redirects only a page request without a hint cookie', () => {
    const status = (
      headers: Record<string, string>,
      options: { cookie?: string; method?: string } = {},
    ) =>
      Login.redirect(
        new Request('https://wallet.tempo.xyz/activity?tab=1', {
          headers: {
            ...headers,
            ...(options.cookie ? { cookie: options.cookie } : {}),
          },
          method: options.method ?? 'GET',
        }),
      )?.status

    expect({
      accountHint: status(navigation, {
        cookie: 'theme=dark; tempo-id-account=0x01',
      }),
      fetch: status({ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }),
      frame: status({ ...navigation, 'sec-fetch-dest': 'iframe' }),
      navigation: status(navigation, { cookie: 'theme=dark' }),
      navigationWithoutCookies: status(navigation),
      noMetadataApi: status({ accept: 'application/json' }),
      noMetadataHtmlRefused: status({
        accept: 'application/json, text/html;q=0',
      }),
      noMetadataPage: status({ accept: 'Text/HTML,application/xhtml+xml' }),
      post: status(navigation, { method: 'POST' }),
      presence: status(navigation, { cookie: 'tempo-id-signed-in=x' }),
      presenceWithoutValue: status(navigation, {
        cookie: 'tempo-id-signed-inX',
      }),
      suffixOfPresence: status(navigation, {
        cookie: 'my-tempo-id-signed-in=x',
      }),
    }).toMatchInlineSnapshot(`
      {
        "accountHint": undefined,
        "fetch": undefined,
        "frame": undefined,
        "navigation": 302,
        "navigationWithoutCookies": 302,
        "noMetadataApi": undefined,
        "noMetadataHtmlRefused": undefined,
        "noMetadataPage": 302,
        "post": undefined,
        "presence": undefined,
        "presenceWithoutValue": 302,
        "suffixOfPresence": 302,
      }
    `)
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
    ['an IP issuer', 'https://wallet.example.org/activity', 'https://10.0.0.5'],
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
