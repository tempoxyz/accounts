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

  test("returns an uncached redirect to the site's sign-in page, with a new state in one of eight cookie slots of the page's own host", () => {
    const request = new Request('https://wallet.tempo.xyz/activity?tab=1', {
      headers: navigation,
    })

    const first = Login.redirect(request)
    const names = new Set(
      Array.from(
        { length: 256 },
        () => Login.redirect(request)?.headers.get('set-cookie')?.split('=')[0],
      ),
    )
    const [pair = '', ...attributes] = (
      first?.headers.get('set-cookie') ?? ''
    ).split('; ')
    const name = pair.slice(0, pair.indexOf('='))
    const state = pair.slice(pair.indexOf('=') + 1)
    const digest = Crypto.createHash('sha256').update(state).digest('hex')
    const location = new URL(first?.headers.get('location') ?? '')
    // A cross-host return could not send the state from this host, and a Tempo ID on another port
    // has no site.
    const other = Login.redirect(request, {
      returnTo: 'https://dashboard.tempo.xyz/',
    })
    const port = Login.redirect(request, { url: 'https://id.tempo.xyz:8443' })
    // A Tempo ID without a site ignores the state of the site's handoff.
    const portPending = Login.redirect(
      new Request(request, {
        headers: {
          ...navigation,
          cookie: pair,
          'sec-fetch-site': 'cross-site',
        },
      }),
      { url: 'https://id.tempo.xyz:8443' },
    )?.status
    // Tempo ID's finish returns from another site to a page with a state, whose authorization takes
    // the pending session. A typed URL with the same state, such as from another tab's unfinished
    // sign-in, starts a new handoff.
    const pending = (site: string) =>
      Login.redirect(
        new Request(request, {
          headers: { ...navigation, cookie: pair, 'sec-fetch-site': site },
        }),
      )?.status

    expect({
      attributes,
      cacheControl: first?.headers.get('cache-control'),
      digest: location.searchParams.get('handoff') === digest,
      location: `${location.origin}${location.pathname}?return_to=${location.searchParams.get('return_to')}`,
      name:
        name ===
        `__Host-tempo-id-login.${Number.parseInt(digest.slice(0, 2), 16) % 8}`,
      // Requests, such as one per tab, spread over eight slots, so the cookies stay bounded.
      names: names.size,
      other: {
        cookie: other?.headers.get('set-cookie'),
        location: other?.headers.get('location'),
      },
      pending: {
        crossSite: pending('cross-site'),
        none: pending('none'),
        sameOrigin: pending('same-origin'),
      },
      port: port?.headers.get('location'),
      portPending,
      // The page's script reads the slots for its authorization. Only the exact names of the
      // eight slots count, not a lookalike with a leading U+00A0 or a ninth slot.
      states: Login.states(
        `a=b; ${pair}; __Host-tempo-id-login.1=short; \u00a0${pair}; ${pair.replace(/\.\d=/, '.8=')}`,
      ).map((value) => (value === state ? '<state>' : value)),
      status: first?.status,
    }).toMatchInlineSnapshot(`
      {
        "attributes": [
          "Path=/",
          "Max-Age=3600",
          "Secure",
          "SameSite=Lax",
        ],
        "cacheControl": "no-store",
        "digest": true,
        "location": "https://tempo.com/login?return_to=https://wallet.tempo.xyz/activity?tab=1",
        "name": true,
        "names": 8,
        "other": {
          "cookie": null,
          "location": "https://id.tempo.xyz/i/session/handoff?return_to=https%3A%2F%2Fdashboard.tempo.xyz%2F",
        },
        "pending": {
          "crossSite": undefined,
          "none": 302,
          "sameOrigin": 302,
        },
        "port": "https://id.tempo.xyz:8443/i/session/handoff?return_to=https%3A%2F%2Fwallet.tempo.xyz%2Factivity%3Ftab%3D1",
        "portPending": 302,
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

  test("redirects a page on the site's own domain, which reads the site's hint cookies, to the site's sign-in page with a state of its own host", () => {
    const redirect = (url: string, cookie?: string) =>
      Login.redirect(
        new Request(url, {
          headers: { ...navigation, ...(cookie ? { cookie } : {}) },
        }),
      )

    const response = redirect('https://tempo.com/console/keys')
    const location = new URL(response?.headers.get('location') ?? '')

    expect({
      cookie: response?.headers
        .get('set-cookie')
        ?.split('=')[0]
        ?.replace(/\.\d$/, '.<slot>'),
      // The site's session sets its own hints, so a page with them renders.
      hinted: redirect('https://tempo.com/console/keys', 'tempo-id-signed-in=x')
        ?.status,
      location: `${location.origin}${location.pathname}?return_to=${location.searchParams.get('return_to')}`,
      // A host whose name only ends like the site's is on another site.
      lookalike: redirect('https://nottempo.com/console')?.status,
      subdomain: redirect('https://docs.tempo.com/guide')?.status,
    }).toMatchInlineSnapshot(`
      {
        "cookie": "__Host-tempo-id-login.<slot>",
        "hinted": undefined,
        "location": "https://tempo.com/login?return_to=https://tempo.com/console/keys",
        "lookalike": undefined,
        "subdomain": 302,
      }
    `)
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

describe('Login.pushedState', () => {
  test('returns the states of the page request cookie for a Tempo ID with a site', () => {
    const first = 'a'.repeat(43)
    const second = 'b'.repeat(43)
    const cookie = `theme=dark; __Host-tempo-id-login.1=${first}; __Host-tempo-id-login.6=${second}`

    expect({
      none: Login.pushedState('theme=dark', { url: 'https://id.tempo.xyz' }),
      site: Login.pushedState(cookie, { url: 'https://id.tempo.xyz' }),
      // A Tempo ID without a site never kept a session pending for the states.
      withoutSite: Login.pushedState(cookie, { url: 'https://id.example.org' }),
    }).toMatchInlineSnapshot(`
      {
        "none": undefined,
        "site": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "withoutSite": undefined,
      }
    `)
  })
})
