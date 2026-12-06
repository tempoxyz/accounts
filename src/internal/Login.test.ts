/**
 * Tests the server's answer to a signed-out page request of a first-party app on Tempo ID's site, and
 * the URL of Tempo ID's sign-in.
 * @module
 */
import * as Crypto from 'node:crypto'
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
      noMetadata: status({ accept: 'text/html,application/xhtml+xml' }),
      post: status(navigation, { method: 'POST' }),
      presence: status(navigation, { cookie: 'tempo-id-signed-in=x' }),
      presenceEmpty: status(navigation, {
        cookie: 'tempo-id-signed-in=; tempo-id-account= ',
      }),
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
        "noMetadata": undefined,
        "post": undefined,
        "presence": undefined,
        "presenceEmpty": 302,
        "presenceWithoutValue": 302,
        "suffixOfPresence": 302,
      }
    `)
  })

  test("returns an uncached redirect to the site's sign-in page, with the digest of a new state in a cookie on Tempo ID's account hint domain", () => {
    const now = Math.floor(Date.now() / 1000)
    const fresh = `${'a'.repeat(43)}~${now - 60}`
    const expired = `${'b'.repeat(43)}~${now - 60 * 60}`
    const request = new Request('https://wallet.tempo.xyz/activity?tab=1', {
      headers: {
        ...navigation,
        cookie: `theme=dark; __Secure-tempo-id-handoff=${fresh}.${expired}.bad`,
      },
    })

    const response = Login.redirect(request)
    const location = new URL(response?.headers.get('location') ?? '')
    const [pair = '', ...attributes] = (
      response?.headers.get('set-cookie') ?? ''
    ).split('; ')
    const states = pair.slice(pair.indexOf('=') + 1).split('.')
    const state = states.at(-1)?.split('~')[0] ?? ''

    expect({
      attributes,
      cacheControl: response?.headers.get('cache-control'),
      digest:
        location.searchParams.get('handoff') ===
        Crypto.createHash('sha256').update(state).digest('hex'),
      kept: states.slice(0, -1).map((entry) => entry === fresh),
      location: `${location.origin}${location.pathname}?return_to=${location.searchParams.get('return_to')}`,
      name: pair.slice(0, pair.indexOf('=')),
      state: /^[\w-]{43}$/.test(state),
      status: response?.status,
    }).toMatchInlineSnapshot(`
      {
        "attributes": [
          "Domain=tempo.xyz",
          "Path=/",
          "Max-Age=3600",
          "HttpOnly",
          "Secure",
          "SameSite=Lax",
        ],
        "cacheControl": "no-store",
        "digest": true,
        "kept": [
          true,
        ],
        "location": "https://tempo.com/login?return_to=https://wallet.tempo.xyz/activity?tab=1",
        "name": "__Secure-tempo-id-handoff",
        "state": true,
        "status": 302,
      }
    `)
  })

  test("returns the redirect through the handoff on Tempo ID's origin for a Tempo ID without a site", () => {
    const request = new Request('https://wallet.example.org/activity', {
      headers: navigation,
    })

    const response = Login.redirect(request, { url: 'https://id.example.org' })

    expect({
      cookie: response?.headers.get('set-cookie'),
      location: response?.headers.get('location'),
    }).toMatchInlineSnapshot(`
      {
        "cookie": null,
        "location": "https://id.example.org/i/session/handoff?return_to=https%3A%2F%2Fwallet.example.org%2Factivity",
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
