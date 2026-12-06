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

  test("returns an uncached redirect to the site's sign-in page, with a new state in one of eight cookie slots for the handoff's finish", () => {
    const request = new Request('https://wallet.tempo.xyz/activity?tab=1', {
      headers: navigation,
    })

    const first = Login.redirect(request)
    const names = new Set(
      Array.from(
        { length: 256 },
        () => Login.redirect(request)?.headers.getSetCookie()[0]?.split('=')[0],
      ),
    )
    const read = (response: Response | undefined) => {
      const location = new URL(response?.headers.get('location') ?? '')
      const [finish = '', page = ''] = response?.headers.getSetCookie() ?? []
      const [pair = '', ...attributes] = finish.split('; ')
      const name = pair.slice(0, pair.indexOf('='))
      const state = pair.slice(pair.indexOf('=') + 1).split('~')[0] ?? ''
      const digest = Crypto.createHash('sha256').update(state).digest('hex')
      return {
        attributes,
        // The page's own host keeps the state too, for the authorization that takes the session.
        page: page.replace(state, '<state>'),
        cacheControl: response?.headers.get('cache-control'),
        digest: location.searchParams.get('handoff') === digest,
        location: `${location.origin}${location.pathname}?return_to=${location.searchParams.get('return_to')}`,
        name:
          name ===
          `__Secure-tempo-id-handoff.${Number.parseInt(digest.slice(0, 2), 16) % 8}`,
        state: /^[\w-]{43}$/.test(state),
        status: response?.status,
      }
    }

    // A start keeps the page's latest four states, so a sign-in in another tab keeps this one's.
    const earlier = Array.from({ length: 4 }, () => 'a'.repeat(43)).join('.')
    const kept = Login.redirect(
      new Request(request, {
        headers: { ...navigation, cookie: `__Host-tempo-id-login=${earlier}` },
      }),
    )
      ?.headers.getSetCookie()[1]
      ?.split(';')[0]
      ?.split('=')[1]
      ?.split('.')

    expect({
      // Requests, such as one per tab, spread over eight slots, so the cookies stay bounded.
      names: names.size,
      first: read(first),
      kept: kept?.map((value) =>
        value === 'a'.repeat(43) ? 'earlier' : 'new',
      ),
    }).toMatchInlineSnapshot(`
      {
        "first": {
          "attributes": [
            "Domain=tempo.xyz",
            "Path=/i/session/handoff/finish",
            "Max-Age=3600",
            "HttpOnly",
            "Secure",
            "SameSite=Lax",
          ],
          "cacheControl": "no-store",
          "digest": true,
          "location": "https://tempo.com/login?return_to=https://wallet.tempo.xyz/activity?tab=1",
          "name": true,
          "page": "__Host-tempo-id-login=<state>; Path=/; Max-Age=3600; Secure; SameSite=Lax",
          "state": true,
          "status": 302,
        },
        "kept": [
          "earlier",
          "earlier",
          "earlier",
          "new",
        ],
        "names": 8,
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
