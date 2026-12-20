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

  test("returns an uncached redirect through the handoff on Tempo ID's origin, with a state in one of eight cookie slots of the page's own host that marks the page's sign-in, and passes a page that returns with a state", () => {
    const request = new Request('https://wallet.tempo.xyz/activity?tab=1', {
      headers: navigation,
    })
    // A state cookie of the page's own host, which an unfinished sign-in left.
    const state = 'A'.repeat(43)
    const pair = `__Host-tempo-id-login.3=${state}`

    const response = Login.redirect(request)
    const [set = '', ...attributes] = (
      response?.headers.get('set-cookie') ?? ''
    ).split('; ')
    // Requests, such as one per tab, spread over eight slots, so the cookies stay bounded.
    const names = new Set(
      Array.from(
        { length: 256 },
        () => Login.redirect(request)?.headers.get('set-cookie')?.split('=')[0],
      ),
    )
    // A return to another host could not read the page's cookie.
    const other = Login.redirect(request, {
      returnTo: 'https://dashboard.tempo.xyz/',
    })?.headers.get('set-cookie')
    // Tempo ID's finish returned from another site to a page with such a state, whose authorization
    // takes the pending session. A typed URL with the same state starts a new handoff.
    const returned = (site: string) =>
      Login.redirect(
        new Request(request, {
          headers: { ...navigation, cookie: pair, 'sec-fetch-site': site },
        }),
      )?.status
    // A Tempo ID without a site ignores that state.
    const port = Login.redirect(
      new Request(request, {
        headers: {
          ...navigation,
          cookie: pair,
          'sec-fetch-site': 'cross-site',
        },
      }),
      { url: 'https://id.tempo.xyz:8443' },
    )?.headers.get('location')

    expect({
      attributes,
      cacheControl: response?.headers.get('cache-control'),
      // The page's restore reads the state, so it authorizes past an earlier sign-out of the app.
      cookie: Login.states(set).length,
      location: response?.headers.get('location'),
      names: names.size,
      other,
      port,
      returned: {
        crossSite: returned('cross-site'),
        none: returned('none'),
        sameOrigin: returned('same-origin'),
        sameSite: returned('same-site'),
      },
      // The page's script reads the slots for its authorization. Only the exact names of the
      // eight slots count, not a lookalike with a leading U+00A0 or a ninth slot.
      states: Login.states(
        `a=b; ${pair}; __Host-tempo-id-login.1=short; \u00a0${pair}; ${pair.replace(/\.\d=/, '.8=')}`,
      ).map((value) => (value === state ? '<state>' : value)),
      status: response?.status,
    }).toMatchInlineSnapshot(`
      {
        "attributes": [
          "Path=/",
          "Max-Age=3600",
          "Secure",
          "SameSite=Lax",
        ],
        "cacheControl": "no-store",
        "cookie": 1,
        "location": "https://id.tempo.xyz/i/session/handoff?return_to=https%3A%2F%2Fwallet.tempo.xyz%2Factivity%3Ftab%3D1",
        "names": 8,
        "other": null,
        "port": "https://id.tempo.xyz:8443/i/session/handoff?return_to=https%3A%2F%2Fwallet.tempo.xyz%2Factivity%3Ftab%3D1",
        "returned": {
          "crossSite": undefined,
          "none": 302,
          "sameOrigin": 302,
          "sameSite": undefined,
        },
        "states": [
          "<state>",
        ],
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

  test('reads a cookie header with a long run of whitespace inside an entry in linear time', () => {
    // A trim with a regular expression takes seconds on this header, past the test's timeout.
    const cookie = `a${' '.repeat(200_000)}b=c`
    const start = performance.now()

    const response = Login.redirect(
      new Request('https://wallet.tempo.xyz/activity', {
        headers: { ...navigation, cookie },
      }),
    )

    expect({
      fast: performance.now() - start < 1_000,
      status: response?.status,
    }).toMatchInlineSnapshot(`
      {
        "fast": true,
        "status": 302,
      }
    `)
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

  test("names the page's chain at the handoff of a Tempo ID with a site", () => {
    const request = new Request('https://wallet.tempo.xyz/activity', {
      headers: navigation,
    })

    const response = Login.redirect(request, { chain: 'testnet' })

    expect(response?.headers.get('location')).toMatchInlineSnapshot(
      `"https://id.tempo.xyz/i/session/handoff?chain=testnet&return_to=https%3A%2F%2Fwallet.tempo.xyz%2Factivity"`,
    )
  })

  test("names the page's chain at the handoff of a Tempo ID without a site", () => {
    const request = new Request('https://wallet.example.org/activity', {
      headers: navigation,
    })

    const response = Login.redirect(request, {
      chain: 'testnet',
      url: 'https://id.example.org',
    })

    expect(response?.headers.get('location')).toMatchInlineSnapshot(
      `"https://id.example.org/i/session/handoff?chain=testnet&return_to=https%3A%2F%2Fwallet.example.org%2Factivity"`,
    )
  })
})

describe('Login.signInUrl', () => {
  const origin = 'https://wallet.tempo.xyz'
  const page = (search: string, base = 'https://tempo.com/login') =>
    `${base}?${search}`
  const rows = [
    [
      'a logout handoff to the page',
      page(`return_to=${encodeURIComponent(`${origin}/`)}&handoff=abc`),
    ],
    ['a script URL', 'javascript:alert(document.domain)'],
    [
      'a page without handoff',
      page(`return_to=${encodeURIComponent(`${origin}/`)}`),
    ],
    [
      'a return to another origin',
      page(
        `return_to=${encodeURIComponent('https://evil.example/')}&handoff=abc`,
      ),
    ],
    [
      'another path',
      page(
        `return_to=${encodeURIComponent(`${origin}/`)}&handoff=abc`,
        'https://tempo.com/phish',
      ),
    ],
    ['no value', undefined],
  ] as const

  test("accepts only a sign-in page with a handoff that returns to the page's origin", () => {
    const results = Object.fromEntries(
      rows.map(([name, value]) => [name, Login.signInUrl(value, { origin })]),
    )

    expect(results).toMatchInlineSnapshot(`
      {
        "a logout handoff to the page": "https://tempo.com/login?return_to=https%3A%2F%2Fwallet.tempo.xyz%2F&handoff=abc",
        "a page without handoff": undefined,
        "a return to another origin": undefined,
        "a script URL": undefined,
        "another path": undefined,
        "no value": undefined,
      }
    `)
  })
})

describe('Login.signInUrl', () => {
  const origin = 'https://wallet.tempo.xyz'
  const page = (search: string, base = 'https://tempo.com/login') =>
    `${base}?${search}`
  const rows = [
    [
      'a logout handoff to the page',
      page(`return_to=${encodeURIComponent(`${origin}/`)}&handoff=abc`),
    ],
    ['a script URL', 'javascript:alert(document.domain)'],
    [
      'a page without handoff',
      page(`return_to=${encodeURIComponent(`${origin}/`)}`),
    ],
    [
      'a return to another origin',
      page(
        `return_to=${encodeURIComponent('https://evil.example/')}&handoff=abc`,
      ),
    ],
    [
      'another path',
      page(
        `return_to=${encodeURIComponent(`${origin}/`)}&handoff=abc`,
        'https://tempo.com/phish',
      ),
    ],
    ['no value', undefined],
  ] as const

  test("accepts only a sign-in page with a handoff that returns to the page's origin", () => {
    const results = Object.fromEntries(
      rows.map(([name, value]) => [name, Login.signInUrl(value, { origin })]),
    )

    expect(results).toMatchInlineSnapshot(`
      {
        "a logout handoff to the page": "https://tempo.com/login?return_to=https%3A%2F%2Fwallet.tempo.xyz%2F&handoff=abc",
        "a page without handoff": undefined,
        "a return to another origin": undefined,
        "a script URL": undefined,
        "another path": undefined,
        "no value": undefined,
      }
    `)
  })
})
