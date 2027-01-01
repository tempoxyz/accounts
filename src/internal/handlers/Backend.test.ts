/**
 * Runs the `backend` and `siwe` plugins' sign-in routes through `accounts.handler`, with a memory
 * store, at a Tempo ID URL where nothing listens, so a route that sends a request to Tempo ID fails.
 * @module
 */
import { PGlite } from '@electric-sql/pglite'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Consumers from 'node:stream/consumers'
import { Base64 } from 'ox'
import { custom } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { parseSiweMessage } from 'viem/siwe'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../../Accounts.js'
import { backend } from '../../plugins/backend.js'
import { relay } from '../../plugins/relay.js'
import { siwe } from '../../plugins/siwe.js'
import { viem } from '../../plugins/viem.js'
import * as Session from '../../Session.js'
import * as Store from '../../Store.js'
import * as Api from '../Api.js'
import * as BackendCookie from '../BackendCookie.js'
import * as BackendSessions from '../BackendSessions.js'
import * as Backend from './Backend.js'

const origin = 'https://app.example.com'

describe('fetch', () => {
  test('GET /login redirects to Tempo ID with the callback under basePath, and sets the pending cookies', async () => {
    const accounts = instance()

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes?tab=1`),
    )
    const location = new URL(response.headers.get('location')!)

    expect(response.status).toMatchInlineSnapshot(`302`)
    expect(location.origin + location.pathname).toMatchInlineSnapshot(
      `"http://127.0.0.1:9/oauth2/authorize"`,
    )
    expect(location.searchParams.get('redirect_uri')).toMatchInlineSnapshot(
      `"https://app.example.com/accounts/auth/callback"`,
    )
    expect(response.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.pending.<id>=<start>:%2Fnotes%3Ftab%3D1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-id.pending=<id>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-id.return=%2Fnotes%3Ftab%3D1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-id.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
  })

  test('GET /login keeps no returnTo of another origin', async () => {
    const accounts = instance()

    const responses = await Promise.all(
      [
        '//evil.example/x',
        'https://evil.example',
        '/\\evil.example',
        'notes',
        '//app.example.com//evil.example/x',
        '/.//evil.example/x',
      ].map((value) =>
        accounts.handler.fetch(
          new Request(
            `${origin}/accounts/auth/login?returnTo=${encodeURIComponent(value)}`,
          ),
        ),
      ),
    )

    expect(
      responses.map(
        (response) =>
          response.headers
            .getSetCookie()
            .find((cookie) => cookie.startsWith(BackendCookie.pendingPrefix))!
            .split(';')[0]!
            .split(':')[1],
      ),
    ).toMatchInlineSnapshot(`
      [
        "%2F",
        "%2F",
        "%2F",
        "%2F",
        "%2F",
        "%2F",
      ]
    `)
  })

  test('GET /callback of a denial returns to / for a returnTo whose path starts with //', async () => {
    const accounts = instance()
    const returnTo = '//app.example.com//app.example.com//evil.example/x'
    const login = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
      ),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )

    const response = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(login) } },
      ),
    )

    expect(response.headers.get('location')).toMatchInlineSnapshot(
      `"/?error=access_denied"`,
    )
  })

  test('GET /login passes the loginHint and prompt query parameters to Tempo ID, and drops a prompt other than login', async () => {
    const accounts = instance()

    const responses = await Promise.all(
      [
        'loginHint=user%40example.com&prompt=login',
        'loginHint=&prompt=none',
      ].map((query) =>
        accounts.handler.fetch(
          new Request(`${origin}/accounts/auth/login?${query}`),
        ),
      ),
    )

    expect(
      responses.map((response) => {
        const { searchParams } = new URL(response.headers.get('location')!)
        return {
          login_hint: searchParams.get('login_hint'),
          prompt: searchParams.get('prompt'),
        }
      }),
    ).toMatchInlineSnapshot(`
      [
        {
          "login_hint": "user@example.com",
          "prompt": "login",
        },
        {
          "login_hint": null,
          "prompt": null,
        },
      ]
    `)
  })

  test('GET /login answers 503 temporarily_unavailable, sets no cookie, and redirects nowhere, when the pushed request receives no response', async () => {
    const accounts = instance({ clientSecret: 'secret' })

    // Nothing listens at the URL, so the push to `/oauth2/par` receives no response.
    const response = await accounts.handler
      .fetch(new Request(`${origin}/accounts/auth/login?returnTo=/notes`))
      .catch((error: Error) => `${error.name}: ${error.message}`)

    expect(
      response instanceof Response
        ? {
            body: await response.json(),
            cookies: response.headers.getSetCookie(),
            location: response.headers.get('location'),
            status: response.status,
          }
        : response,
    ).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "temporarily_unavailable",
        },
        "cookies": [],
        "location": null,
        "status": 503,
      }
    `)
  })

  test("GET /login rejects with the fault of the instance's own access key, which sends no request", async () => {
    const accounts = instance({
      accessKey: { expiry: 1, limits: [{ limit: '1', token: 'ousd' }] },
      clientSecret: 'secret',
    })

    const response = await accounts.handler
      .fetch(new Request(`${origin}/accounts/auth/login`))
      .catch((error: Accounts.RequestError) => [error.name, error.reason])

    expect(response).toMatchInlineSnapshot(`
      [
        "Accounts.RequestError",
        "expiry_passed",
      ]
    `)
  })

  test('GET /callback returns to returnTo with the denial, and sets no session cookie', async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )

    const response = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(login) } },
      ),
    )

    expect(response.status).toMatchInlineSnapshot(`302`)
    expect(response.headers.get('location')).toMatchInlineSnapshot(
      `"/notes?error=access_denied"`,
    )
    expect(response.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.pending.<id>=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.pending=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.return=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.failed=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300",
      ]
    `)
  })

  test('GET /callback removes the reason of returnTo for a denial without a reason', async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/login?returnTo=${encodeURIComponent('/report?reason=spam')}`,
      ),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )

    const response = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(login) } },
      ),
    )

    expect(response.headers.get('location')).toMatchInlineSnapshot(
      `"/report?error=access_denied"`,
    )
  })

  test('GET /callback returns to returnTo with the reason of a refused code exchange', async () => {
    const server = Http.createServer((_request, response) => {
      response.writeHead(429, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: 'invalid_request',
          error_description: 'Too many requests. Retry later.',
          reason: 'rate_limited',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as { port: number }
    const accounts = Accounts.create({
      clientId: origin,
      handler: { basePath: '/accounts' },
      plugins: [backend({ store: Store.memory() })],
      url: `http://127.0.0.1:${port}`,
    })
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=${state}`, {
        headers: { cookie: cookies(login) },
      }),
    )

    expect(response.headers.get('location')).toMatchInlineSnapshot(
      `"/notes?error=invalid_request&reason=rate_limited"`,
    )
  })

  test("GET /callback of another sign-in's state returns the page that posts it to the dialog, and keeps the redirect sign-in", async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )

    const foreign = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=other`, {
        headers: { cookie: cookies(login) },
      }),
    )
    const denial = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(login) } },
      ),
    )

    expect({
      cookies: foreign.headers.getSetCookie(),
      location: foreign.headers.get('location'),
      status: foreign.status,
    }).toMatchInlineSnapshot(`
      {
        "cookies": [
          "__Host-tempo-id.failed=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300",
        ],
        "location": null,
        "status": 200,
      }
    `)
    expect(denial.headers.get('location')).toMatchInlineSnapshot(
      `"/notes?error=access_denied"`,
    )
  })

  test('GET /callback completes each of two sign-ins that two tabs started, whichever callback arrives first, and returns each to its own returnTo', async () => {
    const accounts = instance()

    // The tabs share one cookie jar, so a later sign-in's cookies replace an earlier one's.
    async function tabs(order: 'first' | 'second') {
      const jar = new Map<string, string>()
      async function send(path: string) {
        const cookie = [...jar].map(([name, value]) => `${name}=${value}`)
        const response = await accounts.handler.fetch(
          new Request(`${origin}${path}`, {
            headers: { cookie: cookie.join('; ') },
          }),
        )
        for (const entry of response.headers.getSetCookie()) {
          const [pair = ''] = entry.split(';')
          const index = pair.indexOf('=')
          const value = pair.slice(index + 1)
          if (value) jar.set(pair.slice(0, index), value)
          else jar.delete(pair.slice(0, index))
        }
        return response
      }
      const states = []
      for (const path of ['/a', '/b']) {
        const login = await send(`/accounts/auth/login?returnTo=${path}`)
        states.push(
          new URL(login.headers.get('location')!).searchParams.get('state'),
        )
      }
      if (order === 'second') states.reverse()
      const locations = []
      for (const state of states) {
        const response = await send(
          `/accounts/auth/callback?error=access_denied&state=${state}`,
        )
        locations.push(`${response.status} ${response.headers.get('location')}`)
      }
      return { cookies: [...jar.keys()], locations }
    }

    const results = [await tabs('first'), await tabs('second')]

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "cookies": [
            "__Host-tempo-id.failed",
          ],
          "locations": [
            "302 /a?error=access_denied",
            "302 /b?error=access_denied",
          ],
        },
        {
          "cookies": [
            "__Host-tempo-id.failed",
          ],
          "locations": [
            "302 /b?error=access_denied",
            "302 /a?error=access_denied",
          ],
        },
      ]
    `)
  })

  test("GET /callback of one Tempo ID origin's sign-in keeps the sign-in in progress of another origin's instance on the same host and store, whose callback then completes", async () => {
    const store = Store.memory()
    const [own, other] = (
      [
        ['/accounts', 'http://127.0.0.1:9'],
        ['/other', 'http://127.0.0.2:9'],
      ] as const
    ).map(([basePath, url]) =>
      Accounts.create({
        clientId: origin,
        handler: { basePath },
        plugins: [backend({ store })],
        url,
      }),
    )
    // The pending cookies of both instances share their names and path, so each callback carries both.
    const jar = new Map<string, string>()
    async function send(accounts: typeof own, path: string) {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`)
      const response = await accounts!.handler.fetch(
        new Request(`${origin}${path}`, {
          headers: { cookie: cookie.join('; ') },
        }),
      )
      for (const entry of response.headers.getSetCookie()) {
        const [pair = ''] = entry.split(';')
        const index = pair.indexOf('=')
        const value = pair.slice(index + 1)
        if (value) jar.set(pair.slice(0, index), value)
        else jar.delete(pair.slice(0, index))
      }
      return response
    }
    const states = []
    for (const [accounts, path] of [
      [own, '/accounts/auth/login?returnTo=/a'],
      [other, '/other/auth/login?returnTo=/b'],
    ] as const) {
      const login = await send(accounts, path)
      states.push(
        new URL(login.headers.get('location')!).searchParams.get('state'),
      )
    }

    const first = await send(
      own,
      `/accounts/auth/callback?error=access_denied&state=${states[0]}`,
    )
    const kept = [...jar.keys()].map((name) =>
      name.replace(/^(__Host-tempo-id\.pending\.)[\w-]+$/, '$1<id>'),
    )
    const second = await send(
      other,
      `/other/auth/callback?error=access_denied&state=${states[1]}`,
    )

    expect({
      cookies: [...jar.keys()],
      kept,
      locations: [first, second].map(
        (response) => `${response.status} ${response.headers.get('location')}`,
      ),
    }).toMatchInlineSnapshot(`
      {
        "cookies": [
          "__Host-tempo-id.failed",
        ],
        "kept": [
          "__Host-tempo-id.pending",
          "__Host-tempo-id.return",
          "__Host-tempo-id.pending.<id>",
          "__Host-tempo-id.failed",
        ],
        "locations": [
          "302 /a?error=access_denied",
          "302 /b?error=access_denied",
        ],
      }
    `)
  })

  test('GET /callback completes each of two sign-ins whose GET /login requests two tabs sent at once', async () => {
    const accounts = instance()

    // Both tabs send their request before either response arrives, so each reads the same cookies.
    const logins = await Promise.all(
      ['/a', '/b'].map((path) =>
        accounts.handler.fetch(
          new Request(`${origin}/accounts/auth/login?returnTo=${path}`),
        ),
      ),
    )
    const responses = [...logins]
    for (const login of logins) {
      const state = new URL(login.headers.get('location')!).searchParams.get(
        'state',
      )
      responses.push(
        await accounts.handler.fetch(
          new Request(
            `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
            { headers: { cookie: cookies(...responses) } },
          ),
        ),
      )
    }

    expect({
      cookie: cookies(...responses),
      locations: responses
        .slice(logins.length)
        .map(
          (response) =>
            `${response.status} ${response.headers.get('location')}`,
        ),
    }).toMatchInlineSnapshot(`
      {
        "cookie": "__Host-tempo-id.failed=1",
        "locations": [
          "302 /a?error=access_denied",
          "302 /b?error=access_denied",
        ],
      }
    `)
  })

  test('GET /login drops the oldest of 4 sign-ins that start in the same second, so the 3 newest complete', async () => {
    const accounts = instance()
    const logins: Response[] = []
    for (const path of ['/a', '/b', '/c', '/d'])
      logins.push(
        await accounts.handler.fetch(
          new Request(`${origin}/accounts/auth/login?returnTo=${path}`, {
            headers: { cookie: cookies(...logins) },
          }),
        ),
      )

    const locations = await Promise.all(
      logins.map(async (login) => {
        const state = new URL(login.headers.get('location')!).searchParams.get(
          'state',
        )
        const response = await accounts.handler.fetch(
          new Request(
            `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
            { headers: { cookie: cookies(...logins) } },
          ),
        )
        return `${response.status} ${response.headers.get('location')}`
      }),
    )

    expect(locations).toMatchInlineSnapshot(`
      [
        "200 null",
        "302 /b?error=access_denied",
        "302 /c?error=access_denied",
        "302 /d?error=access_denied",
      ]
    `)
  })

  test("GET /callback relays the callback of a dialog sign-in that another tab's redirect sign-in followed, and POST /callback redeems it", async () => {
    const accounts = instance()
    const dialog = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await dialog.json()) as { url: string }
    const state = new URL(url).searchParams.get('state')
    const redirect = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { cookie: cookies(dialog) },
      }),
    )
    const cookie = cookies(dialog, redirect)
    const callback = `${origin}/accounts/auth/callback?error=access_denied&state=${state}`

    const popup = await accounts.handler.fetch(
      new Request(callback, { headers: { cookie } }),
    )
    const posted = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback`, {
        body: JSON.stringify({ url: callback }),
        headers: { cookie, origin },
        method: 'POST',
      }),
    )

    expect([
      popup.status,
      popup.headers.get('location'),
      posted.status,
      await posted.json(),
    ]).toMatchInlineSnapshot(`
      [
        200,
        null,
        400,
        {
          "error": "access_denied",
          "error_description": "The user denied the request. Start the request again to ask once more.",
        },
      ]
    `)
  })

  test('GET /callback reads at most 3 sign-ins of crafted pending cookies', async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const accounts = instance({
      store: Store.from({
        ...memory,
        getItem: (key) => {
          if (key.startsWith('tempo-id:pending:')) reads.push(key)
          return memory.getItem(key)
        },
      }),
    })
    const started = Math.floor(Date.now() / 1000).toString(36)
    const value = Array.from(
      { length: 50 },
      (_, index) => `id${index}.${started}:%2F`,
    ).join('|')
    const own = Array.from(
      { length: 50 },
      (_, index) => `${BackendCookie.pendingPrefix}own${index}=${started}:%2F`,
    ).join('; ')

    await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=state`, {
        headers: { cookie: `__Host-tempo-id.pendings=${value}; ${own}` },
      }),
    )

    expect(reads.length).toMatchInlineSnapshot(`3`)
  })

  test('GET /login keeps each pending cookie under 4096 bytes, so the newest sign-in completes beside a long returnTo', async () => {
    const accounts = instance()
    const long = `/notes?data=${'a'.repeat(2000)}`
    const first = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/login?returnTo=${encodeURIComponent(long)}`,
      ),
    )
    const second = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/login?returnTo=${encodeURIComponent(`${long}b`)}`,
        {
          headers: { cookie: cookies(first) },
        },
      ),
    )
    const state = new URL(second.headers.get('location')!).searchParams.get(
      'state',
    )

    const denial = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        {
          headers: { cookie: cookies(first, second) },
        },
      ),
    )

    expect([
      [...first.headers.getSetCookie(), ...second.headers.getSetCookie()].every(
        (cookie) => cookie.length <= 4096,
      ),
      denial.status,
      denial.headers.get('location')!.endsWith('ab&error=access_denied'),
    ]).toMatchInlineSnapshot(`
      [
        true,
        302,
        true,
      ]
    `)
  })

  test("GET /callback completes its sign-in when another sign-in's lookup throws, such as for a corrupted pending entry", async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const first = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/a`),
    )
    const second = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/b`, {
        headers: { cookie: cookies(first) },
      }),
    )
    // The entry holds no pending state, so its lookup throws a TypeError, not a refusal.
    await store.setItem(
      `tempo-id:pending:${cookies(second).match(/pending=([\w-]+)/)![1]}`,
      'corrupted',
    )
    const state = new URL(first.headers.get('location')!).searchParams.get(
      'state',
    )

    const denial = await accounts.handler
      .fetch(
        new Request(
          `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
          {
            headers: { cookie: cookies(first, second) },
          },
        ),
      )
      .catch((error: Error) => error)

    expect(
      denial instanceof Response
        ? denial.headers.get('location')
        : denial.message,
    ).toMatchInlineSnapshot(`"/a?error=access_denied"`)
  })

  test('GET /callback returns the page that posts it to the dialog for a pending cookie whose sign-ins all expired, since an expired entry leaves the cookie', async () => {
    const accounts = instance()
    const started = (Math.floor(Date.now() / 1000) - 11 * 60).toString(36)
    const cookie = `__Host-tempo-id.pendings=id_1.${started}:%2Fa`

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=other`, {
        headers: { cookie },
      }),
    )

    expect([response.status, response.headers.get('location')])
      .toMatchInlineSnapshot(`
      [
        200,
        null,
      ]
    `)
  })

  test("POST /callback with a forged state keeps another tab's redirect sign-in, whose callback then completes", async () => {
    const accounts = instance()
    const redirect = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/a`),
    )
    const state = new URL(redirect.headers.get('location')!).searchParams.get(
      'state',
    )
    const dialog = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { cookie: cookies(redirect), origin },
        method: 'POST',
      }),
    )
    const forged = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback`, {
        body: JSON.stringify({
          url: `${origin}/accounts/auth/callback?code=code&state=forged`,
        }),
        headers: { cookie: cookies(redirect, dialog), origin },
        method: 'POST',
      }),
    )
    const pending = cookies(redirect, dialog, forged)

    const denial = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        {
          headers: { cookie: pending },
        },
      ),
    )

    expect([forged.status, denial.status, denial.headers.get('location')])
      .toMatchInlineSnapshot(`
      [
        400,
        302,
        "/a?error=access_denied",
      ]
    `)
  })

  test("GET /callback completes a redirect sign-in while another tab's dialog sign-in is in progress", async () => {
    const accounts = instance()
    const redirect = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/a`),
    )
    const state = new URL(redirect.headers.get('location')!).searchParams.get(
      'state',
    )
    const dialog = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { cookie: cookies(redirect), origin },
        method: 'POST',
      }),
    )
    const cookie = cookies(redirect, dialog)

    const denial = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        {
          headers: { cookie },
        },
      ),
    )

    expect([
      denial.status,
      denial.headers.get('location'),
      denial.headers
        .getSetCookie()
        .some((entry) => entry.startsWith('__Host-tempo-id.dialog=;')),
    ]).toMatchInlineSnapshot(`
      [
        302,
        "/a?error=access_denied",
        false,
      ]
    `)
  })

  test("GET /callback returns the page that posts it to the dialog for a dialog popup's callback beside a redirect sign-in that the store no longer holds", async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const redirect = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/a`),
    )
    await store.removeItem(
      `tempo-id:pending:${cookies(redirect).match(/pending=([\w-]+)/)![1]}`,
    )

    const popup = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?code=code&state=signed-message`,
        {
          headers: { cookie: cookies(redirect) },
        },
      ),
    )

    expect([popup.status, popup.headers.get('location')])
      .toMatchInlineSnapshot(`
      [
        200,
        null,
      ]
    `)
  })

  test('GET /callback without a redirect sign-in in progress returns the page that posts it to the dialog, which returns a tab to / with invalid_request', async () => {
    const accounts = instance()

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=state`),
    )

    expect(response.status).toMatchInlineSnapshot(`200`)
    expect(await response.text()).toContain(
      "location.replace('/?error=invalid_request')",
    )
  })

  test('POST /login starts a sign-in in the dialog, and returns its URL', async () => {
    const accounts = instance()

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await response.json()) as { url: string }
    const query = new URL(url).searchParams

    expect(response.status).toMatchInlineSnapshot(`200`)
    expect([
      query.get('display'),
      query.get('redirect_uri'),
      query.has('state'),
    ]).toMatchInlineSnapshot(`
      [
        "popup",
        "https://app.example.com/accounts/auth/callback",
        true,
      ]
    `)
    expect(response.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.pending.<id>=<start>!; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-id.pending=<id>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-id.return=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.dialog=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
      ]
    `)
  })

  test('POST /login does not push the request of an app that pushes, since the frame takes its parameters', async () => {
    const accounts = Accounts.create({
      clientId: origin,
      clientSecret: 'secret',
      handler: { basePath: '/accounts' },
      plugins: [backend({ store: Store.memory() })],
      url: 'http://127.0.0.1:9',
    })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await response.json()) as { url: string }

    expect(new URL(url).searchParams.has('request_uri')).toMatchInlineSnapshot(
      `false`,
    )
  })

  test('POST /login and POST /callback refuse another origin', async () => {
    const accounts = instance()

    const responses = await Promise.all(
      ['/accounts/auth/login', '/accounts/auth/callback'].map((path) =>
        accounts.handler.fetch(
          new Request(`${origin}${path}`, {
            body: JSON.stringify({ url: `${origin}/accounts/auth/callback` }),
            headers: { origin: 'https://evil.example' },
            method: 'POST',
          }),
        ),
      ),
    )

    expect(responses.map((response) => response.status)).toMatchInlineSnapshot(`
      [
        403,
        403,
      ]
    `)
  })

  test("GET /callback of the dialog's sign-in returns the page that posts it to the dialog, and redeems nothing", async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await login.json()) as { url: string }
    const state = new URL(url).searchParams.get('state')

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=${state}`, {
        headers: { cookie: cookies(login) },
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`200`)
    expect([
      response.headers.get('content-type'),
      response.headers
        .get('content-security-policy')
        ?.replace(/nonce-[^']+/, 'nonce-<nonce>'),
      response.headers.get('referrer-policy'),
    ]).toMatchInlineSnapshot(`
      [
        "text/html; charset=utf-8",
        "default-src 'none'; script-src 'nonce-<nonce>'",
        "no-referrer",
      ]
    `)
    expect(response.headers.getSetCookie()).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.failed=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300",
      ]
    `)
    expect(await response.text()).toContain(
      "new BroadcastChannel('tempo-id:dialog:' + state)",
    )
  })

  test('POST /callback refuses a forged state, and deletes the cookies of the sign-in', async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback`, {
        body: JSON.stringify({
          url: `${origin}/accounts/auth/callback?code=code&state=forged`,
        }),
        headers: { cookie: cookies(login), origin },
        method: 'POST',
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`400`)
    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "error": "invalid_request",
        "error_description": "Invalid \`state\` in the callback URL. Start sign-in again from this app.",
        "field": "state",
      }
    `)
    expect(response.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.pending.<id>=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.pending=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.return=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
  })

  test("POST /callback returns the denial of the dialog's sign-in", async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await login.json()) as { url: string }
    const state = new URL(url).searchParams.get('state')

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback`, {
        body: JSON.stringify({
          url: `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        }),
        headers: { cookie: cookies(login), origin },
        method: 'POST',
      }),
    )

    expect([response.status, await response.json()]).toMatchInlineSnapshot(`
      [
        400,
        {
          "error": "access_denied",
          "error_description": "The user denied the request. Start the request again to ask once more.",
        },
      ]
    `)
  })

  test('POST /callback answers 400 for a denial with server_error that the callback URL carries', async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await login.json()) as { url: string }
    const state = new URL(url).searchParams.get('state')

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback`, {
        body: JSON.stringify({
          url: `${origin}/accounts/auth/callback?error=server_error&state=${state}`,
        }),
        headers: { cookie: cookies(login), origin },
        method: 'POST',
      }),
    )

    expect([response.status, await response.json()]).toMatchInlineSnapshot(`
      [
        400,
        {
          "error": "server_error",
          "error_description": "Refused callback: \`server_error\`, without a description. Start the request again.",
        },
      ]
    `)
  })

  test("POST /callback answers 503 with the refusal's description when the code exchange of the dialog's sign-in receives no response", async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await login.json()) as { url: string }
    const state = new URL(url).searchParams.get('state')

    // Nothing listens at the URL, so the code exchange receives no response.
    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback`, {
        body: JSON.stringify({
          url: `${origin}/accounts/auth/callback?code=code&state=${state}`,
        }),
        headers: { cookie: cookies(login), origin },
        method: 'POST',
      }),
    )

    expect([response.status, await response.json()]).toMatchInlineSnapshot(`
      [
        503,
        {
          "error": "server_error",
          "error_description": "The code exchange received no response. Check the connection, and sign in again.",
          "signed_in": true,
        },
      ]
    `)
  })

  test("POST /callback marks a refusal after the code exchange as signed in, so the page's `Accounts.RequestError` has `signedIn`, and a denial has none", async () => {
    const accounts = instance()

    async function refusal(query: string) {
      const login = await accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/login`, {
          headers: { origin },
          method: 'POST',
        }),
      )
      const { url } = (await login.json()) as { url: string }
      const state = new URL(url).searchParams.get('state')
      const response = await accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/callback`, {
          body: JSON.stringify({
            url: `${origin}/accounts/auth/callback?${query}&state=${state}`,
          }),
          headers: { cookie: cookies(login), origin },
          method: 'POST',
        }),
      )
      // The dialog's page reads the response with the same parser.
      const error = await Api.json(response).catch((error: unknown) => error)
      if (!(error instanceof Accounts.RequestError)) throw error
      return {
        code: error.code,
        signedIn: error.signedIn,
        status: error.status,
      }
    }

    // Nothing listens at the URL, so the code exchange after the user's sign-in receives no response.
    expect(await refusal('code=code')).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "signedIn": true,
        "status": 503,
      }
    `)
    expect(await refusal('error=access_denied')).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "signedIn": false,
        "status": 400,
      }
    `)
  })

  test('POST /callback refuses a body without a callback URL', async () => {
    const accounts = instance()

    const responses = await Promise.all(
      ['{}', '{"url":"not a url"}', 'not json'].map((body) =>
        accounts.handler.fetch(
          new Request(`${origin}/accounts/auth/callback`, {
            body,
            headers: { origin },
            method: 'POST',
          }),
        ),
      ),
    )

    expect(
      await Promise.all(
        responses.map(async (response) => [
          response.status,
          ((await response.json()) as { error: string }).error,
        ]),
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          400,
          "invalid_request",
        ],
        [
          400,
          "invalid_request",
        ],
        [
          400,
          "invalid_request",
        ],
      ]
    `)
  })

  test('GET /login after a sign-in in the dialog deletes its mark, so the callback redirects', async () => {
    const accounts = instance()

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { cookie: '__Host-tempo-id.dialog=1' },
      }),
    )

    expect(
      response.headers
        .getSetCookie()
        .filter((cookie) => cookie.startsWith('__Host-tempo-id.dialog=')),
    ).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
  })

  test('GET /login keeps a dialog sign-in of an earlier release as the dialog’s, so its callback relays', async () => {
    const accounts = instance()
    const cookie = '__Host-tempo-id.pending=legacy; __Host-tempo-id.dialog=1'

    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, { headers: { cookie } }),
    )
    const pending = login.headers
      .getSetCookie()
      .find((value) =>
        value.startsWith(`${BackendCookie.pendingPrefix}legacy=`),
      )!
      .split(';')[0]!
    const callback = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=c&state=legacy`, {
        headers: { cookie: pending },
      }),
    )

    expect(pending.split('=')[1]).toMatch(/^[0-9a-z]+!$/)
    expect([callback.status, callback.headers.get('content-type')])
      .toMatchInlineSnapshot(`
        [
          200,
          "text/html; charset=utf-8",
        ]
      `)
  })

  test('GET /login drops the older sign-ins once one does not fit, so a newer one never leaves first', async () => {
    const accounts = instance()
    const started = Math.floor(Date.now() / 1000).toString(36)
    const cookie = `__Host-tempo-id.pendings=b.${started}:%2F${'b'.repeat(2780)}|c.${started}:%2F${'c'.repeat(180)}`

    const response = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/login?returnTo=/${'a'.repeat(280)}`,
        { headers: { cookie } },
      ),
    )
    const pending = response.headers
      .getSetCookie()
      .filter((value) => value.startsWith(BackendCookie.pendingPrefix))
      .map((value) =>
        value.split('=')[0]!.slice(BackendCookie.pendingPrefix.length),
      )

    expect(pending.length).toMatchInlineSnapshot(`1`)
    expect(
      pending.some((id) => id === 'b' || id === 'c'),
    ).toMatchInlineSnapshot(`false`)
  })

  test('GET /callback that relays drops the sign-ins the store no longer holds from the pending cookie', async () => {
    const accounts = instance()
    const started = Math.floor(Date.now() / 1000).toString(36)

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=c&state=other`, {
        headers: {
          cookie: `__Host-tempo-id.pendings=gone.${started}:%2Fnotes`,
        },
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`200`)
    expect(
      response.headers
        .getSetCookie()
        .filter((cookie) => cookie.startsWith('__Host-tempo-id.pendings=')),
    ).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.pendings=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
  })

  test('GET /login keeps the newest sign-in in the cookies the earlier release reads, so it completes while a deployment runs both', async () => {
    const accounts = instance()

    const first = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/a`),
    )
    const second = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/b`, {
        headers: { cookie: cookies(first) },
      }),
    )
    const value = (name: string) =>
      second.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(`${name}=`))!
        .split(';')[0]!
        .slice(name.length + 1)

    const own = (response: Response) =>
      response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(BackendCookie.pendingPrefix))!
        .split('=')[0]!
        .slice(BackendCookie.pendingPrefix.length)

    // The earlier release reads the pending cookie as one session ID: the second tab's.
    expect(value('__Host-tempo-id.pending')).toBe(own(second))
    expect(value('__Host-tempo-id.pending')).not.toBe(
      cookies(first).match(/pending=([\w-]+)/)![1],
    )
    expect(value('__Host-tempo-id.return')).toMatchInlineSnapshot(`"%2Fb"`)
    expect(
      cookies(first, second)
        .split('; ')
        .filter((cookie) => cookie.startsWith(BackendCookie.pendingPrefix))
        .length,
    ).toMatchInlineSnapshot(`2`)
  })

  test('GET /callback that leaves a dialog sign-in newest marks it for the earlier release', async () => {
    const accounts = instance()
    const dialog = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const redirect = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/b`, {
        headers: { cookie: cookies(dialog) },
      }),
    )
    const state = new URL(redirect.headers.get('location')!).searchParams.get(
      'state',
    )

    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(dialog, redirect) } },
      ),
    )

    expect(
      callback.headers
        .getSetCookie()
        .filter((cookie) => cookie.startsWith('__Host-tempo-id.dialog='))
        // A second can pass between the sign-in and the callback.
        .map((cookie) => cookie.replace('Max-Age=599', 'Max-Age=600')),
    ).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.dialog=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
      ]
    `)
  })

  test('GET /session answers 503 and keeps the cookie while the store is unavailable', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      'create table tempo_id_store (key text primary key, value text not null, expires_at bigint);',
    )
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({ session: session() })
    const read = () =>
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/session`, {
          headers: { cookie: `__Host-tempo-id.sid=${id}` },
        }),
      )

    await database.exec(
      'alter table tempo_id_store rename column value to unavailable',
    )
    const failed = await read()
    await database.exec(
      'alter table tempo_id_store rename column unavailable to value',
    )
    const restored = await read()

    expect(failed.status).toMatchInlineSnapshot(`503`)
    expect(failed.headers.get('cache-control')).toMatchInlineSnapshot(
      `"no-store"`,
    )
    expect(failed.headers.get('set-cookie')).toMatchInlineSnapshot(`null`)
    expect(await failed.json()).toMatchInlineSnapshot(`
      {
        "error": "temporarily_unavailable",
      }
    `)
    expect(await restored.json()).toMatchInlineSnapshot(`
      {
        "session": {
          "account": null,
          "method": "tempo-id",
          "user": {
            "email": "user@example.com",
            "id": "user_1",
          },
        },
      }
    `)
  })

  test('GET /session throws, and answers no 503, for a stored session that holds no valid JSON', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      'create table tempo_id_store (key text primary key, value text not null, expires_at bigint);',
    )
    const accounts = instance({
      store: Store.postgres({
        query: (text, values) => database.query(text, [...values]),
      }),
    })
    const { id } = await accounts.backend.save({ session: session() })
    await database.exec(`update tempo_id_store set value = '{'`)

    const result = await accounts.handler
      .fetch(
        new Request(`${origin}/accounts/auth/session`, {
          headers: { cookie: `__Host-tempo-id.sid=${id}` },
        }),
      )
      .then(
        (response) => response.status,
        (error: Error) => error.name,
      )

    expect(result).toMatchInlineSnapshot(`"Store.InvalidValueError"`)
  })

  test('GET /session returns the user and Tempo Account, without tokens', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/session`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}` },
      }),
    )

    expect(response.headers.get('cache-control')).toMatchInlineSnapshot(
      `"no-store"`,
    )
    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "session": {
          "account": null,
          "method": "tempo-id",
          "user": {
            "email": "user@example.com",
            "id": "user_1",
          },
        },
      }
    `)
  })

  test('GET /session returns null, and deletes a cookie whose session ended', async () => {
    const accounts = instance()

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/session`, {
        headers: { cookie: '__Host-tempo-id.sid=unknown' },
      }),
    )

    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "session": null,
      }
    `)
    expect(response.headers.getSetCookie()).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
  })

  test('GET /session keeps the cookie of an ended session while a sign-in that replaces it is in progress', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`),
    )
    await accounts.backend.end({ id, revoke: false })
    const sid = `__Host-tempo-id.sid=${id}`
    const read = async (cookie: string) => {
      const response = await accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/session`, {
          headers: { cookie },
        }),
      )
      return {
        body: await response.json(),
        cookies: response.headers.getSetCookie(),
      }
    }

    // The callback of another tab can set the new session's cookie before the read's response
    // arrives, and a deletion would then delete the new cookie.
    expect({
      ended: await read(sid),
      grant: await read(`${sid}; __Secure-tempo-id-grant=grant`),
      redirect: await read(`${sid}; ${cookies(login)}`),
      siwe: await read(`${sid}; __Host-tempo-id.siwe=pending`),
    }).toMatchInlineSnapshot(`
      {
        "ended": {
          "body": {
            "session": null,
          },
          "cookies": [
            "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
          ],
        },
        "grant": {
          "body": {
            "session": null,
          },
          "cookies": [],
        },
        "redirect": {
          "body": {
            "session": null,
          },
          "cookies": [],
        },
        "siwe": {
          "body": {
            "session": null,
          },
          "cookies": [],
        },
      }
    `)
  })

  test("GET /session and POST /logout keep the entries of an instance that shares the store, for a cookie that holds the instance's session name", async () => {
    const store = Store.memory()
    const options = {
      chain: 42431,
      clientId: origin,
      store,
      url: 'http://127.0.0.1:9',
    } as const
    // The instance's session name follows `tempo-id:session:`, as a backend's session ID does.
    const name = '["http://127.0.0.1:9","https://app.example.com",42431]'
    // The instance writes its chain selection under `<name>:chain`.
    await Accounts.create(options).switchChain({ chainId: 4217 })
    await store.setItem(`tempo-id:session:${name}`, {
      state: { session: session() },
      version: 0,
    })
    const accounts = instance({ store })

    const read = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/session`, {
        headers: { cookie: `__Host-tempo-id.sid=${name}` },
      }),
    )
    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: `__Host-tempo-id.sid=${name}:chain`, origin },
        method: 'POST',
      }),
    )
    // A restart of the instance's process reads the store.
    const restored = await Accounts.create(options).session.get()

    expect([read.status, await read.json(), logout.status])
      .toMatchInlineSnapshot(`
        [
          200,
          {
            "session": null,
          },
          204,
        ]
      `)
    expect(restored?.user?.id).toMatchInlineSnapshot(`"user_1"`)
    expect(
      await store.getItem(`tempo-id:session:${name}:chain`),
    ).toMatchInlineSnapshot(`4217`)
  })

  test('GET /session returns null and deletes the cookie in one read, when a refresh without a response ends its session', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        expiresAt: 0,
        refreshToken: 'refresh-token',
      }),
    })
    const read = () =>
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/session`, {
          headers: { cookie: `__Host-tempo-id.sid=${id}` },
        }),
      )

    // Nothing listens at the URL, so the refresh of the expired access token and its resends receive
    // no response. Tempo ID may have rotated the refresh token, so the read ends the session.
    const response = await read()

    expect({
      body: await response.json(),
      cacheControl: response.headers.get('cache-control'),
      cookies: response.headers.getSetCookie(),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "session": null,
        },
        "cacheControl": "no-store",
        "cookies": [
          "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "status": 200,
      }
    `)
    expect(await store.getItem(`tempo-id:session:${id}`)).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('GET /session answers 503 and keeps the cookie, when the client assertion of a refresh rejects with a RequestError', async () => {
    const store = Store.memory()
    const accounts = instance({
      clientAssertion: () =>
        Promise.reject(
          new Accounts.RequestError({
            code: 'server_error',
            message: 'The signer is unavailable.',
            status: 503,
          }),
        ),
      store,
    })
    const { id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        expiresAt: 0,
        refreshToken: 'refresh-token',
      }),
    })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/session`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}` },
      }),
    )

    expect({
      body: await response.json(),
      cookies: response.headers.getSetCookie(),
      kept: (await store.getItem(`tempo-id:session:${id}`)) !== undefined,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "temporarily_unavailable",
        },
        "cookies": [],
        "kept": true,
        "status": 503,
      }
    `)
  })

  test('authenticate propagates a failed client assertion on required and silent pages', async () => {
    const fault = new Error('The client assertion failed.')
    const accounts = instance({
      clientAssertion: () => Promise.reject(fault),
      store: Store.memory(),
    })
    const { id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        expiresAt: 0,
        refreshToken: 'refresh-token',
      }),
    })
    const request = new Request(`${origin}/notes`, {
      headers: { cookie: `__Host-tempo-id.sid=${id}` },
    })

    for (const mode of ['required', 'silent'] as const) {
      const result = await accounts.handler
        .authenticate(request, { mode })
        .catch((error: unknown) => error)

      expect(result === fault).toMatchInlineSnapshot(`true`)
    }
  })

  test('authenticate answers 503 for a required page, and signed out for a silent one, when the client assertion of a refresh is rate-limited', async () => {
    const store = Store.memory()
    const accounts = instance({
      clientAssertion: () =>
        Promise.reject(
          new Accounts.RequestError({
            code: 'rate_limited',
            message: 'The signer is rate-limited.',
            status: 429,
          }),
        ),
      store,
    })
    const { id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        expiresAt: 0,
        refreshToken: 'refresh-token',
      }),
    })
    const request = () =>
      new Request(`${origin}/notes`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}` },
      })

    const required = await accounts.handler.authenticate(request())
    const silent = await accounts.handler.authenticate(request(), {
      mode: 'silent',
    })
    const response =
      required.type === 'response' ? required.response : undefined

    expect({
      body: await response?.json(),
      cache: response?.headers.get('cache-control'),
      kept: (await store.getItem(`tempo-id:session:${id}`)) !== undefined,
      silent: silent.type,
      status: response?.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "temporarily_unavailable",
        },
        "cache": "no-store",
        "kept": true,
        "silent": "signedOut",
        "status": 503,
      }
    `)
  })

  test('GET /session returns the session that another process stored on a shared store while the refresh received no response, and keeps the cookie', async () => {
    const store = Store.memory()
    const options = {
      clientId: origin,
      handler: { basePath: '/accounts' },
    } as const
    // Another process on the shared store signs the user in again under the same session ID while
    // this process's refresh is in flight. The token endpoint then drops the connection, so the
    // refresh receives no response.
    const create = (url: string) =>
      Accounts.create({ ...options, plugins: [backend({ store })], url })
    let other: ReturnType<typeof create> | undefined
    let id = ''
    const server = Http.createServer((request) => {
      void other!.backend
        .save({
          id,
          session: Session.from({
            ...session(),
            accessToken: 'access-token-2',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token-2',
          }),
        })
        .finally(() => request.socket.destroy())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as { port: number }
    // Both processes run one deployment, at one Tempo ID `url`.
    const accounts = create(`http://127.0.0.1:${port}`)
    other = create(`http://127.0.0.1:${port}`)
    ;({ id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        expiresAt: 0,
        refreshToken: 'refresh-token',
      }),
    }))

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/session`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}` },
      }),
    )

    expect({
      cookies: response.headers.getSetCookie(),
      method: ((await response.json()) as { session?: { method?: string } })
        .session?.method,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "cookies": [],
        "method": "tempo-id",
        "status": 200,
      }
    `)
  })

  test('GET /session ends the session, returns null, and deletes the cookie, for a session whose tokens a DPoP key binds that the instance lacks', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      clientId: origin,
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return fetch(input, init)
      },
      handler: { basePath: '/accounts' },
      plugins: [backend({ store: Store.memory() })],
      url: 'http://127.0.0.1:9',
    })
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const { id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        accessToken: [
          part({ alg: 'ES256', typ: 'at+jwt' }),
          part({ cnf: { jkt: 'thumbprint' } }),
          'signature',
        ].join('.'),
        expiresAt: 0,
        refreshToken: 'refresh-token',
      }),
    })

    // The refresh refuses `invalid_dpop_proof` before any request, so only the end's revocation sends
    // one, which fails, since nothing listens at the URL.
    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/session`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}` },
      }),
    )

    expect({
      body: await response.json(),
      cookies: response.headers.getSetCookie(),
      requests,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "session": null,
        },
        "cookies": [
          "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "requests": [
          "POST /oauth2/revoke",
        ],
        "status": 200,
      }
    `)
  })

  test('POST /logout refuses another origin, and keeps the session', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: {
          cookie: `__Host-tempo-id.sid=${id}`,
          origin: 'https://evil.example',
        },
        method: 'POST',
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`403`)
    expect(Boolean(await accounts.backend.get({ id }))).toMatchInlineSnapshot(
      `true`,
    )
  })

  test('POST /logout ends the session, and deletes its cookie', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}`, origin },
        method: 'POST',
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`204`)
    expect(response.headers.getSetCookie()).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
      ]
    `)
    expect(await accounts.backend.get({ id })).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('POST /logout ends each sign-in in progress, so its callback signs nobody in, and the session that its callback stored ends', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )
    const pending = login.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(BackendCookie.pendingPrefix))!
      .split('=')[0]!
      .slice(BackendCookie.pendingPrefix.length)
    // A callback that the sign-out overtakes stores its session under the ID of the sign-in.
    await accounts.backend.save({ id: pending, session: session() })

    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: {
          cookie: `${cookies(login)}; __Host-tempo-id.sid=${id}`,
          origin,
        },
        method: 'POST',
      }),
    )
    const callback = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=${state}`, {
        headers: { cookie: cookies(login, logout) },
      }),
    )

    expect(logout.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
        "__Host-tempo-id.pending.<id>=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.pending=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.return=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
    expect(await accounts.backend.get({ id: pending })).toMatchInlineSnapshot(
      `undefined`,
    )
    expect(
      `${callback.status} ${callback.headers.get('location')}`,
    ).toMatchInlineSnapshot(`"200 null"`)
  })

  test('POST /logout ends a sign-in of the dialog or a redirect, so a callback that arrives after it, or redeems its code during it, signs nobody in, also on another process that shares the store', async () => {
    /**
     * Returns the statuses of the sign-out and the callback, whether the callback set the cookies of a
     * sign-in and left a session, and the requests to Tempo ID.
     */
    async function run(options: {
      arrives: 'after' | 'before'
      flow: 'dialog' | 'redirect'
      process: 'other' | 'own'
      sealed: boolean
    }) {
      const { arrives, flow, sealed } = options
      const gate = Promise.withResolvers<void>()
      const tempoId = await issuer({ token: () => gate.promise })
      const store = Store.memory()
      // Each instance holds operations of its own, as a replica without session affinity does.
      const create = () =>
        Accounts.create({
          accessKey: false,
          clientId: origin,
          handler: { basePath: '/accounts' },
          plugins: [
            backend({
              ...(sealed
                ? { secret: 'a-secret-of-at-least-32-characters!' }
                : {}),
              store,
            }),
          ],
          url: tempoId.url,
        })
      const own = create()
      const signingOut = options.process === 'own' ? own : create()
      const login = await own.handler.fetch(
        new Request(`${origin}/accounts/auth/login`, {
          headers: { origin },
          method: flow === 'dialog' ? 'POST' : 'GET',
        }),
      )
      const url =
        flow === 'dialog'
          ? ((await login.json()) as { url: string }).url
          : login.headers.get('location')!
      const state = new URL(url).searchParams.get('state')
      const returned = `${origin}/accounts/auth/callback?code=code&state=${state}`
      // The browser sent the callback before the response of the sign-out deleted its cookies.
      const callback = () =>
        own.handler.fetch(
          flow === 'dialog'
            ? new Request(`${origin}/accounts/auth/callback`, {
                body: JSON.stringify({ url: returned }),
                headers: { cookie: cookies(login), origin },
                method: 'POST',
              })
            : new Request(returned, { headers: { cookie: cookies(login) } }),
        )
      const logout = () =>
        signingOut.handler.fetch(
          new Request(`${origin}/accounts/auth/logout`, {
            headers: { cookie: cookies(login), origin },
            method: 'POST',
          }),
        )

      const redeeming = arrives === 'before' ? callback() : undefined
      if (redeeming)
        await expect.poll(() => tempoId.requests).toContain('/oauth2/token')
      const ending = logout()
      // A sign-out on the callback's own process waits for the callback, and one elsewhere ends first.
      if (!redeeming || options.process === 'other') await ending
      gate.resolve()
      const response = await (redeeming ?? callback())
      const ended = await ending
      const id = cookies(login).match(/__Host-tempo-id\.pending=([^;]+)/)![1]!

      const signsIn = response.headers
        .getSetCookie()
        .some((cookie) => /^__Host-tempo-id\.(?:sid|signed-out)=/.test(cookie))

      return [
        ended.status,
        response.status,
        signsIn ? 'cookies' : 'no cookies',
        (await own.backend.get({ id })) ? 'session' : 'no session',
        ...tempoId.requests,
      ].join(', ')
    }

    const results: Record<string, string> = {}
    for (const flow of ['dialog', 'redirect'] as const)
      for (const sealed of [false, true])
        for (const arrives of ['after', 'before'] as const)
          for (const process of ['other', 'own'] as const)
            results[
              `${flow}, ${sealed ? 'sealed' : 'stored'}, ${arrives} the sign-out of its ${process} process`
            ] = await run({ arrives, flow, process, sealed })

    expect(results).toMatchInlineSnapshot(`
      {
        "dialog, sealed, after the sign-out of its other process": "204, 400, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "dialog, sealed, after the sign-out of its own process": "204, 400, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "dialog, sealed, before the sign-out of its other process": "204, 400, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "dialog, sealed, before the sign-out of its own process": "204, 400, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "dialog, stored, after the sign-out of its other process": "204, 400, no cookies, no session",
        "dialog, stored, after the sign-out of its own process": "204, 400, no cookies, no session",
        "dialog, stored, before the sign-out of its other process": "204, 400, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "dialog, stored, before the sign-out of its own process": "204, 400, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "redirect, sealed, after the sign-out of its other process": "204, 200, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "redirect, sealed, after the sign-out of its own process": "204, 200, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "redirect, sealed, before the sign-out of its other process": "204, 200, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "redirect, sealed, before the sign-out of its own process": "204, 200, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "redirect, stored, after the sign-out of its other process": "204, 200, no cookies, no session",
        "redirect, stored, after the sign-out of its own process": "204, 200, no cookies, no session",
        "redirect, stored, before the sign-out of its other process": "204, 200, no cookies, no session, /oauth2/token, /oauth2/revoke",
        "redirect, stored, before the sign-out of its own process": "204, 200, no cookies, no session, /oauth2/token, /oauth2/revoke",
      }
    `)
  })

  test('POST /logout ends the session of a callback that completes on another process while the sign-out records its end', async () => {
    const recording = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const token = Promise.withResolvers<void>()
    const tempoId = await issuer({ token: () => token.promise })
    const memory = Store.memory()
    const create = (store: Store.Store) =>
      Accounts.create({
        accessKey: false,
        clientId: origin,
        handler: { basePath: '/accounts' },
        plugins: [backend({ store })],
        url: tempoId.url,
      })
    const own = create(memory)
    // The write of the end is slow, as over a network.
    const other = create(
      Store.from({
        ...memory,
        async update(key, fn) {
          if (key.startsWith('tempo-id:ended:')) {
            recording.resolve()
            await gate.promise
          }
          return memory.update!(key, fn)
        },
      }),
    )
    const login = await own.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { url } = (await login.json()) as { url: string }
    const state = new URL(url).searchParams.get('state')
    const id = cookies(login).match(/__Host-tempo-id\.pending=([^;]+)/)![1]!

    // The callback redeems its code while the other process starts the sign-out.
    const redeeming = own.handler.fetch(
      new Request(`${origin}/accounts/auth/callback`, {
        body: JSON.stringify({
          url: `${origin}/accounts/auth/callback?code=code&state=${state}`,
        }),
        headers: { cookie: cookies(login), origin },
        method: 'POST',
      }),
    )
    await expect.poll(() => tempoId.requests).toContain('/oauth2/token')
    const ending = other.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: cookies(login), origin },
        method: 'POST',
      }),
    )
    await recording.promise
    token.resolve()
    const callback = await redeeming
    gate.resolve()
    const logout = await ending

    expect({
      callback: callback.status,
      logout: logout.status,
      requests: tempoId.requests,
      session: await own.backend.get({ id }),
    }).toMatchInlineSnapshot(`
      {
        "callback": 200,
        "logout": 204,
        "requests": [
          "/oauth2/token",
          "/oauth2/revoke",
        ],
        "session": undefined,
      }
    `)
  })

  test('sends one revocation for a callback and an end of another process, whichever finds the session first, also when the callback fails to read it', async () => {
    async function run(
      first: 'callback' | 'end',
      options: { unread?: boolean | undefined } = {},
    ) {
      // Whether the callback's reads of the session fail.
      let failing = options.unread ?? false
      const memory = Store.memory()
      const revoking = Promise.withResolvers<void>()
      const stored = Promise.withResolvers<void>()
      const token = Promise.withResolvers<void>()
      const { callback, id, other, own, requests } = await redirecting({
        // The end waits for its turn until the callback revokes.
        other: Store.from({
          ...memory,
          async lock(key, fn, options) {
            if (first === 'callback') await revoking.promise
            return memory.lock!(key, fn, options)
          },
        }),
        // The callback reads the record of the end once the end revokes.
        own: Store.from({
          ...memory,
          async getItem(key) {
            if (first === 'end' && key.startsWith('tempo-id:ended:'))
              await revoking.promise
            if (failing && key.startsWith('tempo-id:session:'))
              throw new Error('The store timed out.')
            return memory.getItem(key)
          },
          async setItem(key, value, options) {
            await memory.setItem(key, value, options)
            if (key.startsWith('tempo-id:session:')) stored.resolve()
          },
        }),
        revoke() {
          revoking.resolve()
          return 200
        },
        token: () => token.promise,
      })

      const redeeming = callback()
      await expect.poll(() => requests).toContain('/oauth2/token')
      if (first === 'end') {
        token.resolve()
        await stored.promise
      }
      const ending = other.backend.end({ id })
      if (first === 'callback') {
        await expect
          .poll(() => memory.getItem(`tempo-id:ended:${id}`))
          .toBeDefined()
        token.resolve()
      }
      await ending
      const { status } = await redeeming
      failing = false
      const session = await own.backend.get({ id })
      return { callback: status, requests, session }
    }

    expect({
      callback: await run('callback'),
      end: await run('end'),
      unread: await run('end', { unread: true }),
    }).toMatchInlineSnapshot(`
      {
        "callback": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
            "/oauth2/revoke",
          ],
          "session": undefined,
        },
        "end": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
            "/oauth2/revoke",
          ],
          "session": undefined,
        },
        "unread": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
            "/oauth2/revoke",
          ],
          "session": undefined,
        },
      }
    `)
  })

  test('sends no revocation for a callback that an end with `revoke: false` ends, also of another process, or one that joins an end in progress there', async () => {
    async function run(process: 'joined' | 'other' | 'own') {
      const store = Store.memory()
      const token = Promise.withResolvers<void>()
      const { callback, id, other, own, requests } = await redirecting({
        other: store,
        own: store,
        token: () => token.promise,
      })

      const redeeming = callback()
      await expect.poll(() => requests).toContain('/oauth2/token')
      const earlier =
        process === 'joined' ? other.backend.end({ id }) : undefined
      const ending = (process === 'own' ? own : other).backend.end({
        id,
        revoke: false,
      })
      // An end of the callback's own process waits for the callback.
      if (process !== 'own') await Promise.all([earlier, ending])
      token.resolve()
      const { status } = await redeeming
      await ending
      const session = await own.backend.get({ id })
      return { callback: status, requests, session }
    }

    expect({
      joined: await run('joined'),
      other: await run('other'),
      own: await run('own'),
    }).toMatchInlineSnapshot(`
      {
        "joined": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
          ],
          "session": undefined,
        },
        "other": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
          ],
          "session": undefined,
        },
        "own": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
          ],
          "session": undefined,
        },
      }
    `)
  })

  test('sends no revocation for a callback when an end with `revoke: false` joins an end of another process, while either one waits for its turn on the store', async () => {
    async function run(waiting: 'callback' | 'end') {
      const memory = Store.memory()
      const arrived = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const token = Promise.withResolvers<void>()
      const waits = Store.from({
        ...memory,
        async lock(key, fn, options) {
          if (key === `tempo-id:end:${id}`) {
            arrived.resolve()
            await gate.promise
          }
          return memory.lock!(key, fn, options)
        },
      })
      const { callback, id, other, own, requests } = await redirecting({
        other: waiting === 'end' ? waits : memory,
        own: waiting === 'callback' ? waits : memory,
        token: () => token.promise,
      })

      const redeeming = callback()
      await expect.poll(() => requests).toContain('/oauth2/token')
      const ending = other.backend.end({ id })
      if (waiting === 'callback') {
        await ending
        // The callback reads the record of the end, and then waits for its turn.
        token.resolve()
      }
      await arrived.promise
      const joining = other.backend.end({ id, revoke: false })
      // The record of the second end lands while the first one still waits.
      await expect
        .poll(() => memory.getItem(`tempo-id:ended:${id}`))
        .toHaveProperty('unrevokedAt')
      if (waiting === 'end') {
        token.resolve()
        await redeeming
      }
      gate.resolve()
      await Promise.all([ending, joining])
      const { status } = await redeeming
      const session = await own.backend.get({ id })
      return { callback: status, requests, session }
    }

    expect({
      callback: await run('callback'),
      end: await run('end'),
    }).toMatchInlineSnapshot(`
      {
        "callback": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
          ],
          "session": undefined,
        },
        "end": {
          "callback": 400,
          "requests": [
            "/oauth2/token",
          ],
          "session": undefined,
        },
      }
    `)
  })

  test('ends a redirect whose start still pushes its authorization request, also a sealed one', async () => {
    async function run(options: { secret?: string | undefined }) {
      const gate = Promise.withResolvers<void>()
      const { requests, states, url } = await issuer({
        par: () => gate.promise,
      })
      const accounts = Accounts.create({
        accessKey: false,
        clientId: origin,
        plugins: [backend({ ...options, store: Store.memory() })],
        redirectUri: `${origin}/callback`,
        url,
      })
      const id = 'session_1'

      const starting = accounts.backend.start({ id, par: true })
      await expect.poll(() => requests).toContain('/oauth2/par')
      await accounts.backend.end({ id })
      gate.resolve()
      const { sealed } = await starting
      const completed = await accounts.backend
        .complete({
          id,
          sealed,
          url: `${origin}/callback?code=code&state=${states[0]}`,
        })
        .then(
          () => 'signed in',
          (error: Error) => error.name,
        )
      return { completed, session: await accounts.backend.get({ id }) }
    }

    expect({
      sealed: await run({ secret: 'a-secret-of-at-least-32-characters!' }),
      stored: await run({}),
    }).toMatchInlineSnapshot(`
      {
        "sealed": {
          "completed": "Accounts.PendingNotFoundError",
          "session": undefined,
        },
        "stored": {
          "completed": "Accounts.PendingNotFoundError",
          "session": undefined,
        },
      }
    `)
  })

  test('POST /logout answers 503, and keeps the session for a later end, when the revocation for a callback in progress fails', async () => {
    const store = Store.memory()
    const token = Promise.withResolvers<void>()
    const statuses = [503, 200]
    const { callback, cookie, id, own, requests } = await redirecting({
      other: store,
      own: store,
      revoke: () => statuses.shift()!,
      token: () => token.promise,
    })

    const redeeming = callback()
    await expect.poll(() => requests).toContain('/oauth2/token')
    const ending = own.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie, origin },
        method: 'POST',
      }),
    )
    token.resolve()
    const redeemed = await redeeming
    const logout = await ending
    const kept = (await own.backend.get({ id }))?.method
    await own.backend.end({ id })

    expect({
      callback: redeemed.status,
      kept,
      logout: logout.status,
      requests,
      session: await own.backend.get({ id }),
    }).toMatchInlineSnapshot(`
      {
        "callback": 400,
        "kept": "tempo-id",
        "logout": 503,
        "requests": [
          "/oauth2/token",
          "/oauth2/revoke",
          "/oauth2/revoke",
        ],
        "session": undefined,
      }
    `)
  })

  test('POST /logout answers 503, and ends the session, when the store fails to end a sign-in in progress', async () => {
    const memory = Store.memory()
    // The store refuses the record of each end.
    const store = Store.from({
      ...memory,
      update(key, fn) {
        if (key.startsWith('tempo-id:ended:'))
          return Promise.reject(new Error('Refused write.'))
        return memory.update!(key, fn)
      },
    })
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({ session: session() })

    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}`, origin },
        method: 'POST',
      }),
    )

    expect({
      logout: logout.status,
      session: await accounts.backend.get({ id }),
    }).toMatchInlineSnapshot(`
      {
        "logout": 503,
        "session": undefined,
      }
    `)
  })

  test('POST /logout ends the active session, deletes the cookies, and answers 503 when revocation of a pending session fails', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const pending = login.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(BackendCookie.pendingPrefix))!
      .split('=')[0]!
      .slice(BackendCookie.pendingPrefix.length)
    // A callback that the sign-out overtakes stores its session under the ID of the sign-in. Its
    // revocation fails, since nothing listens at the URL of Tempo ID.
    await accounts.backend.save({
      id: pending,
      session: Session.from({ ...session(), refreshToken: 'refresh-token' }),
    })

    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: {
          cookie: `${cookies(login)}; __Host-tempo-id.sid=${id}`,
          origin,
        },
        method: 'POST',
      }),
    )

    expect(logout.status).toMatchInlineSnapshot(`503`)
    expect(logout.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
        "__Host-tempo-id.pending.<id>=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.pending=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.return=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
    expect(await accounts.backend.get({ id })).toMatchInlineSnapshot(
      `undefined`,
    )
    expect(
      Boolean(await accounts.backend.get({ id: pending })),
    ).toMatchInlineSnapshot(`true`)
  })

  test('POST /backchannel-logout answers 400 for a body without a logout token, and for a token that does not verify, and keeps the session', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    const post = (body: string) =>
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/backchannel-logout`, {
          body,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          method: 'POST',
        }),
      )

    const [missing, invalid] = await Promise.all([
      post(''),
      post('logout_token=forged'),
    ])

    expect({
      invalid: [
        invalid.status,
        ((await invalid.json()) as { error: string }).error,
      ],
      missing: [
        missing.status,
        ((await missing.json()) as { error: string }).error,
      ],
    }).toMatchInlineSnapshot(`
      {
        "invalid": [
          400,
          "invalid_request",
        ],
        "missing": [
          400,
          "invalid_request",
        ],
      }
    `)
    expect((await accounts.backend.get({ id }))?.id).toBe(id)
  })

  test('POST /backchannel-logout answers 503 when the key set of Tempo ID cannot be fetched, so Tempo ID sends the token again', async () => {
    const accounts = instance()
    const part = (value: unknown) =>
      Base64.fromString(JSON.stringify(value), { pad: false, url: true })
    const logoutToken = [
      part({ alg: 'RS256', kid: 'key_1', typ: 'logout+jwt' }),
      part({ sid: 'sid_1' }),
      'signature',
    ].join('.')

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/backchannel-logout`, {
        body: new URLSearchParams({ logout_token: logoutToken }),
        method: 'POST',
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`503`)
  })

  test('POST /backchannel-logout answers 413 for a body above 64 KiB, and stops reading at the chunk that crosses 64 KiB', async () => {
    const accounts = instance()
    const chunk = new TextEncoder().encode('a'.repeat(16 * 1_024))
    // Any server can post to the route, so the body streams 16 MiB, which the route must not buffer.
    let read = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (read === 0)
          controller.enqueue(new TextEncoder().encode('logout_token='))
        if (read >= 16 * 1_024 * 1_024) return controller.close()
        read += chunk.byteLength
        controller.enqueue(chunk)
      },
    })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/backchannel-logout`, {
        body,
        duplex: 'half',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        method: 'POST',
      } as RequestInit),
    )

    expect({
      error: ((await response.json()) as { error: string }).error,
      read: read <= 80 * 1_024,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "error": "invalid_request",
        "read": true,
        "status": 413,
      }
    `)
  })

  test('GET and POST /callback answer 503 temporarily_unavailable, and keep the pending cookies, when the store fails, so a retry redeems the callback', async () => {
    // Postgres refuses each query of the store while its column is renamed, as a database that goes
    // down does.
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      'create table tempo_id_store (key text primary key, value text not null, expires_at bigint);',
    )
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    const accounts = instance({ store })
    const redirect = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const dialog = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { cookie: cookies(redirect), origin },
        method: 'POST',
      }),
    )
    const cookie = cookies(redirect, dialog)
    const states = {
      dialog: new URL(
        ((await dialog.json()) as { url: string }).url,
      ).searchParams.get('state'),
      redirect: new URL(redirect.headers.get('location')!).searchParams.get(
        'state',
      ),
    }
    const callbacks = () =>
      Promise.all([
        accounts.handler.fetch(
          new Request(
            `${origin}/accounts/auth/callback?error=access_denied&state=${states.redirect}`,
            { headers: { cookie } },
          ),
        ),
        accounts.handler.fetch(
          new Request(`${origin}/accounts/auth/callback`, {
            body: JSON.stringify({
              url: `${origin}/accounts/auth/callback?error=access_denied&state=${states.dialog}`,
            }),
            headers: { cookie, origin },
            method: 'POST',
          }),
        ),
      ])

    await database.exec(
      'alter table tempo_id_store rename column value to unavailable',
    )
    const failed = await callbacks()
    await database.exec(
      'alter table tempo_id_store rename column unavailable to value',
    )
    const retried = await callbacks()

    expect(
      await Promise.all(
        [...failed, ...retried].map(async (response) => [
          response.status,
          response.headers.get('location') ??
            response.headers.get('cache-control'),
          ((await response.json().catch(() => ({}))) as { error?: string })
            .error,
          response.headers.getSetCookie().length,
        ]),
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          503,
          "no-store",
          "temporarily_unavailable",
          0,
        ],
        [
          503,
          "no-store",
          "temporarily_unavailable",
          0,
        ],
        [
          302,
          "/notes?error=access_denied",
          undefined,
          5,
        ],
        [
          400,
          "no-store",
          "access_denied",
          4,
        ],
      ]
    `)
  })

  test('GET and POST /login, and POST /siwe/challenge, answer 503 temporarily_unavailable, and set no cookie, when the store fails, so a retry starts the sign-in', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      'create table tempo_id_store (key text primary key, value text not null, expires_at bigint);',
    )
    const accounts = siweInstance({
      store: Store.postgres({
        query: (text, values) => database.query(text, [...values]),
      }),
    })
    const starts = () =>
      Promise.all(
        [
          new Request(`${origin}/accounts/auth/login`),
          new Request(`${origin}/accounts/auth/login`, {
            headers: { origin },
            method: 'POST',
          }),
          new Request(`${origin}/accounts/auth/siwe/challenge`, {
            headers: { origin },
            method: 'POST',
          }),
        ].map((request) =>
          accounts.handler.fetch(request).then(
            async (response) => [
              response.status,
              response.headers.get('cache-control'),
              response.status === 503 ? await response.json() : undefined,
              response.headers.getSetCookie().length,
            ],
            (error: Error) => `throws ${error.name}`,
          ),
        ),
      )

    await database.exec(
      'alter table tempo_id_store rename column value to unavailable',
    )
    const failed = await starts()
    await database.exec(
      'alter table tempo_id_store rename column unavailable to value',
    )
    const retried = await starts()

    expect(failed).toMatchInlineSnapshot(`
      [
        [
          503,
          "no-store",
          {
            "error": "temporarily_unavailable",
          },
          0,
        ],
        [
          503,
          "no-store",
          {
            "error": "temporarily_unavailable",
          },
          0,
        ],
        [
          503,
          "no-store",
          {
            "error": "temporarily_unavailable",
          },
          0,
        ],
      ]
    `)
    expect(retried).toMatchInlineSnapshot(`
      [
        [
          302,
          "no-store",
          undefined,
          4,
        ],
        [
          200,
          "no-store",
          undefined,
          4,
        ],
        [
          200,
          "no-store",
          undefined,
          1,
        ],
      ]
    `)
  })

  test('GET /callback throws, and answers no 503, for an error other than a failed store call', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      'create table tempo_id_store (key text primary key, value text not null, expires_at bigint);',
    )
    const accounts = instance({
      store: Store.postgres({
        query: (text, values) => database.query(text, [...values]),
      }),
    })
    const redirect = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const state = new URL(redirect.headers.get('location')!).searchParams.get(
      'state',
    )
    // A pending entry of another release holds no redirect, so its read throws a TypeError.
    await database.exec(
      `update tempo_id_store set value = '{"createdAt":${Date.now()}}'`,
    )

    const result = await accounts.handler
      .fetch(
        new Request(
          `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
          { headers: { cookie: cookies(redirect) } },
        ),
      )
      .then(
        (response) => response.status,
        (error: Error) => error.name,
      )

    expect(result).toMatchInlineSnapshot(`"TypeError"`)
  })

  test('POST /logout deletes the cookie with 503 if the store fails', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      clientId: origin,
      plugins: [
        backend({
          store: Store.from({
            ...store,
            removeItem: () => Promise.reject(new Error('Store unavailable.')),
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const { id } = await accounts.backend.save({ session: session() })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/api/auth/logout`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}`, origin },
        method: 'POST',
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`503`)
    expect(response.headers.getSetCookie()).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
      ]
    `)
  })

  test('refuses another method with 405, and another path with 404', async () => {
    const accounts = instance()

    const responses = await Promise.all([
      accounts.handler.fetch(new Request(`${origin}/accounts/auth/logout`)),
      accounts.handler.fetch(new Request(`${origin}/accounts/auth/other`)),
    ])

    expect(
      responses.map((response) => [
        response.status,
        response.headers.get('allow'),
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          405,
          "POST",
        ],
        [
          404,
          null,
        ],
      ]
    `)
  })

  test('serves the sign-in routes under /api/auth without basePath, and under /auth with an empty one', async () => {
    const create = (handler?: { basePath: string }) =>
      Accounts.create({
        clientId: origin,
        ...(handler ? { handler } : {}),
        plugins: [backend({ store: Store.memory() })],
        url: 'http://127.0.0.1:9',
      })

    const responses = await Promise.all([
      create().handler.fetch(new Request(`${origin}/api/auth/session`)),
      create().handler.fetch(new Request(`${origin}/api/session`)),
      create({ basePath: '' }).handler.fetch(
        new Request(`${origin}/auth/session`),
      ),
    ])

    expect(responses.map((response) => response.status)).toMatchInlineSnapshot(`
      [
        200,
        404,
        200,
      ]
    `)
  })

  test('serves no sign-in route without the backend plugin', async () => {
    const accounts = Accounts.create({
      clientId: origin,
      handler: { basePath: '/accounts' },
      url: 'http://127.0.0.1:9',
    })

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`),
    )

    expect(response.status).toMatchInlineSnapshot(`404`)
  })
})

describe('fetch with cookie', () => {
  test('GET /login and GET /callback name the cookies with the prefix, and keep __Host- at the path /', async () => {
    const accounts = scopedInstance({ prefix: 'tempo-console' })
    const login = await accounts.handler.fetch(
      new Request(`${origin}/console/auth/login?returnTo=/console/keys`),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )

    const response = await accounts.handler.fetch(
      new Request(
        `${origin}/console/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(login) } },
      ),
    )

    expect(login.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-console.pending.<id>=<start>:%2Fconsole%2Fkeys; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-console.pending=<id>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-console.return=%2Fconsole%2Fkeys; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-console.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
    expect(response.headers.get('location')).toMatchInlineSnapshot(
      `"/console/keys?error=access_denied"`,
    )
    expect(response.headers.getSetCookie().map(masked)).toMatchInlineSnapshot(`
      [
        "__Host-tempo-console.pending.<id>=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-console.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-console.pending=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-console.return=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-console.failed=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300",
      ]
    `)
  })

  test("GET /session, POST /logout, and session.get read only the prefix's session cookie, and keep another app's cookie on the origin", async () => {
    const accounts = scopedInstance({ prefix: 'tempo-console' })
    const { id } = await accounts.backend.save({ session: session() })
    const other = await accounts.backend.save({ session: session() })
    const cookie = `__Host-tempo-id.sid=${other.id}; __Host-tempo-console.sid=${id}`

    const read = await accounts.handler.fetch(
      new Request(`${origin}/console/auth/session`, { headers: { cookie } }),
    )
    const foreign = await accounts.handler.fetch(
      new Request(`${origin}/console/auth/session`, {
        headers: { cookie: `__Host-tempo-id.sid=${other.id}` },
      }),
    )
    const held = await accounts.session.get(
      new Request(`${origin}/console`, { headers: { cookie } }),
    )
    const logout = await accounts.handler.fetch(
      new Request(`${origin}/console/auth/logout`, {
        headers: { cookie, origin },
        method: 'POST',
      }),
    )

    expect((await read.json()).session.user).toMatchInlineSnapshot(`
      {
        "email": "user@example.com",
        "id": "user_1",
      }
    `)
    expect(await foreign.json()).toMatchInlineSnapshot(`
      {
        "session": null,
      }
    `)
    expect(foreign.headers.getSetCookie()).toMatchInlineSnapshot(`[]`)
    expect(held?.method).toMatchInlineSnapshot(`"tempo-id"`)
    expect(logout.headers.getSetCookie()).toMatchInlineSnapshot(`
      [
        "__Host-tempo-console.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-console.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
      ]
    `)
    expect(
      (await accounts.backend.get({ id: other.id }))?.method,
    ).toMatchInlineSnapshot(`"tempo-id"`)
  })

  test('backend refuses a prefix that a cookie name cannot hold', () => {
    const refusals = [
      { prefix: 'tempo id' },
      { prefix: 'tempo;id' },
      { prefix: 'tempo.console' },
    ].map((cookie) => {
      try {
        backend({ cookie, store: Store.memory() })
        return 'created'
      } catch (error) {
        return (error as Error).message
      }
    })

    expect(refusals).toMatchInlineSnapshot(`
      [
        "Invalid \`cookie.prefix\`: "tempo id" holds a character other than letters, digits, \`-\`, and \`_\`. Use a name such as \`tempo-console\`.",
        "Invalid \`cookie.prefix\`: "tempo;id" holds a character other than letters, digits, \`-\`, and \`_\`. Use a name such as \`tempo-console\`.",
        "Invalid \`cookie.prefix\`: "tempo.console" holds a character other than letters, digits, \`-\`, and \`_\`. Use a name such as \`tempo-console\`.",
      ]
    `)
  })
})

describe('fetch with siwe', () => {
  test('POST /siwe/challenge and POST /siwe/verify sign in, and GET /session and POST /logout serve the SIWE session', async () => {
    const accounts = siweInstance()
    const account = privateKeyToAccount(generatePrivateKey())
    const { id: previous } = await accounts.backend.save({ session: session() })

    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }
    const verify = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/verify`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: {
          cookie: `${cookies(challenge)}; __Host-tempo-id.sid=${previous}`,
          origin,
        },
        method: 'POST',
      }),
    )
    const sid = cookies(verify).match(/__Host-tempo-id\.sid=([^;]+)/)![1]!
    const read = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/session`, {
        headers: { cookie: `__Host-tempo-id.sid=${sid}` },
      }),
    )
    const body = await verify.json()
    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: `__Host-tempo-id.sid=${sid}`, origin },
        method: 'POST',
      }),
    )

    expect(
      challenge.headers
        .getSetCookie()
        .map((cookie) => cookie.replace(/siwe=[^;]+/, 'siwe=<id>')),
    ).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.siwe=<id>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
      ]
    `)
    expect(
      verify.headers
        .getSetCookie()
        .map((cookie) => cookie.replace(/sid=[^;]+/, 'sid=<id>')),
    ).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.siwe=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.sid=<id>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400",
        "__Host-tempo-id.switch=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
    expect(body).toEqual({
      session: { account: account.address, method: 'siwe' },
    })
    expect(await read.json()).toEqual(body)
    expect({
      ended: await accounts.backend.get({ id: previous }),
      logout: logout.status,
      session: await accounts.backend.get({ id: sid }),
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "logout": 204,
        "session": undefined,
      }
    `)
  })

  test('POST /logout deletes the SIWE cookie and ends its sign-in, so a verification that arrives after the sign-out signs nobody in', async () => {
    const accounts = siweInstance()
    const account = privateKeyToAccount(generatePrivateKey())
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }

    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )
    // The browser sent the verification before the response of the sign-out deleted the cookie.
    const verify = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/verify`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )

    expect(logout.headers.getSetCookie()).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
        "__Host-tempo-id.siwe=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
    expect({
      body: await verify.json(),
      cookies: verify.headers.getSetCookie(),
      logout: logout.status,
      status: verify.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "invalid_request",
          "error_description": "Invalid challenge: the challenge expired, was spent, or was never issued. Request a new challenge.",
        },
        "cookies": [
          "__Host-tempo-id.siwe=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "logout": 204,
        "status": 400,
      }
    `)
  })

  test('POST /logout ends the session of a SIWE verification that the sign-out overtook', async () => {
    const accounts = siweInstance()
    const account = privateKeyToAccount(generatePrivateKey())
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }
    const verify = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/verify`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )
    const sid = cookies(verify).match(/__Host-tempo-id\.sid=([^;]+)/)![1]!

    // The browser sent the sign-out before the response of the verification set the session cookie.
    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )

    expect({
      logout: logout.status,
      session: await accounts.backend.get({ id: sid }),
      verify: verify.status,
    }).toMatchInlineSnapshot(`
      {
        "logout": 204,
        "session": undefined,
        "verify": 200,
      }
    `)
  })

  test('POST /logout during a SIWE verification ends the sign-in, so the verification stores no session', async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const accounts = siweInstance({
      read: async () => {
        entered.resolve()
        await gate.promise
      },
    })
    const account = privateKeyToAccount(generatePrivateKey())
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }
    const id = cookies(challenge).match(/__Host-tempo-id\.siwe=([^;]+)/)![1]!

    // The verification spent the challenge, and waits for the chain while the sign-out runs.
    const verifying = accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/verify`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )
    await entered.promise
    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )
    gate.resolve()
    const verify = await verifying

    expect({
      body: await verify.json(),
      cookies: verify.headers.getSetCookie(),
      logout: logout.status,
      session: await accounts.backend.get({ id }),
      status: verify.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "invalid_request",
          "error_description": "Invalid challenge: the challenge expired, was spent, or was never issued. Request a new challenge.",
        },
        "cookies": [
          "__Host-tempo-id.siwe=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "logout": 204,
        "session": undefined,
        "status": 400,
      }
    `)
  })

  test('POST /logout on another process that shares the store ends a SIWE sign-in during its verification', async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const store = Store.memory()
    // Each instance holds operations of its own, as a replica without session affinity does.
    const [own, other] = [
      siweInstance({
        read: async () => {
          entered.resolve()
          await gate.promise
        },
        store,
      }),
      siweInstance({ store }),
    ]
    const account = privateKeyToAccount(generatePrivateKey())
    const challenge = await own.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }
    const id = cookies(challenge).match(/__Host-tempo-id\.siwe=([^;]+)/)![1]!

    // The verification spent the challenge, and waits for the chain while the other process signs out.
    const verifying = own.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/verify`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )
    await entered.promise
    const logout = await other.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )
    gate.resolve()
    const verify = await verifying

    expect({
      logout: logout.status,
      session: await own.backend.get({ id }),
      verify: verify.status,
    }).toMatchInlineSnapshot(`
      {
        "logout": 204,
        "session": undefined,
        "verify": 400,
      }
    `)
  })

  test('POST /logout answers 503, and deletes the cookies, when the store fails to delete the SIWE sign-in', async () => {
    const memory = Store.memory()
    // The store refuses the deletion of each session's entry.
    const store = Store.from({
      ...memory,
      removeItem(key) {
        if (key.startsWith('tempo-id:session:'))
          return Promise.reject(new Error('Refused delete.'))
        return memory.removeItem(key)
      },
    })
    const accounts = siweInstance({ store })
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )

    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )

    expect({
      body: await logout.json(),
      cookies: logout.headers.getSetCookie(),
      status: logout.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "temporarily_unavailable",
        },
        "cookies": [
          "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
          "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
          "__Host-tempo-id.siwe=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "status": 503,
      }
    `)
  })

  test('POST /logout answers 503, and deletes the cookies, when the end of a custom sessions adapter throws synchronously', async () => {
    const accounts = Accounts.create({
      chain: 4217,
      clientId: origin,
      handler: { basePath: '/accounts' },
      plugins: [
        backend({
          sessions: () => {
            const sessions = BackendSessions.create(
              Accounts.from({ clientId: origin, url: 'http://127.0.0.1:9' }),
              { store: Store.memory() },
            )
            // The end throws before it returns a promise.
            return {
              ...sessions,
              end() {
                throw new Error('Refused delete.')
              },
            }
          },
        }),
        siwe(),
        viem({ transport: transport() }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )

    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )

    expect({
      body: await logout.json(),
      cookies: logout.headers.getSetCookie(),
      status: logout.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "temporarily_unavailable",
        },
        "cookies": [
          "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
          "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
          "__Host-tempo-id.siwe=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "status": 503,
      }
    `)
  })

  test('POST /siwe/verify sets the session cookie until the session expires, so the browser keeps it after a restart', async () => {
    const accounts = siweInstance()
    const account = privateKeyToAccount(generatePrivateKey())
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }

    const verify = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/verify`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )

    expect(
      verify.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith('__Host-tempo-id.sid='))!
        .replace(/sid=[^;]+/, 'sid=<id>'),
    ).toMatchInlineSnapshot(
      `"__Host-tempo-id.sid=<id>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400"`,
    )
  })

  test('POST /siwe/verify over a Tempo ID session deletes it, and sends no revocation', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: origin,
      fetch: (input, init) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return fetch(input, init)
      },
      handler: { basePath: '/accounts' },
      plugins: [
        backend({ store: Store.memory() }),
        siwe(),
        viem({ transport: transport() }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const account = privateKeyToAccount(generatePrivateKey())
    const { id: previous } = await accounts.backend.save({
      session: Session.from({ ...session(), refreshToken: 'refresh-token' }),
    })
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }

    const verify = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/verify`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: {
          cookie: `${cookies(challenge)}; __Host-tempo-id.sid=${previous}`,
          origin,
        },
        method: 'POST',
      }),
    )

    expect({
      ended: await accounts.backend.get({ id: previous }),
      requests,
      status: verify.status,
    }).toMatchInlineSnapshot(`
      {
        "ended": undefined,
        "requests": [],
        "status": 200,
      }
    `)
  })

  test("GET /callback after POST /siwe/challenge returns the page that posts it to the dialog, for a page that severs the popup's opener", async () => {
    const accounts = siweInstance()
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )

    const callback = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/callback?code=code&state=state`, {
        headers: { cookie: cookies(challenge) },
      }),
    )

    expect({
      location: callback.headers.get('location'),
      status: callback.status,
      type: callback.headers.get('content-type'),
    }).toMatchInlineSnapshot(`
      {
        "location": null,
        "status": 200,
        "type": "text/html; charset=utf-8",
      }
    `)
  })

  test("POST /siwe/verify refuses a signature that is not the account's with 403, and a request without a challenge with 400", async () => {
    const accounts = siweInstance()
    const named = privateKeyToAccount(generatePrivateKey())
    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        body: JSON.stringify({ address: named.address }),
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }
    const verify = (cookie?: string) =>
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/siwe/verify`, {
          body: JSON.stringify({
            address: named.address,
            message,
            signature: '0x' + 'ab'.repeat(65),
          }),
          headers: { ...(cookie ? { cookie } : {}), origin },
          method: 'POST',
        }),
      )

    const refused = await verify(cookies(challenge))
    const missing = await verify()

    expect({
      cookies: refused.headers.getSetCookie(),
      missing: [missing.status, await missing.json()],
      refused: [refused.status, await refused.json()],
    }).toMatchInlineSnapshot(`
      {
        "cookies": [
          "__Host-tempo-id.siwe=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "missing": [
          400,
          {
            "error": "invalid_request",
            "error_description": "Missing challenge: no SIWE sign-in is in progress in this browser. Request a new challenge.",
          },
        ],
        "refused": [
          403,
          {
            "error": "access_denied",
            "error_description": "Invalid signature: the account does not sign the message. Sign the message with the account that it names.",
          },
        ],
      }
    `)
  })

  test('POST /callback, POST /siwe/challenge, and POST /siwe/verify answer 413 for a body above 64 KiB, and stop reading at the chunk that crosses 64 KiB', async () => {
    const accounts = siweInstance()
    const results = await Promise.all(
      ['callback', 'siwe/challenge', 'siwe/verify'].map(async (path) => {
        const chunk = new TextEncoder().encode('a'.repeat(16 * 1_024))
        // The `Origin` check passes for any client, so the body streams 16 MiB, which the route must
        // not buffer.
        let read = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (read === 0)
              controller.enqueue(new TextEncoder().encode('{"a":"'))
            if (read >= 16 * 1_024 * 1_024) return controller.close()
            read += chunk.byteLength
            controller.enqueue(chunk)
          },
        })
        const response = await accounts.handler.fetch(
          new Request(`${origin}/accounts/auth/${path}`, {
            body,
            duplex: 'half',
            headers: { 'content-type': 'application/json', origin },
            method: 'POST',
          } as RequestInit),
        )
        return {
          error: ((await response.json()) as { error: string }).error,
          path,
          read: read <= 80 * 1_024,
          status: response.status,
        }
      }),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "error": "invalid_request",
          "path": "callback",
          "read": true,
          "status": 413,
        },
        {
          "error": "invalid_request",
          "path": "siwe/challenge",
          "read": true,
          "status": 413,
        },
        {
          "error": "invalid_request",
          "path": "siwe/verify",
          "read": true,
          "status": 413,
        },
      ]
    `)
  })

  test('POST /siwe/challenge and POST /siwe/verify refuse another origin, and a malformed body', async () => {
    const accounts = siweInstance()

    const responses = await Promise.all([
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/siwe/challenge`, {
          headers: { origin: 'https://evil.example' },
          method: 'POST',
        }),
      ),
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/siwe/verify`, {
          body: '{}',
          headers: { origin: 'https://evil.example' },
          method: 'POST',
        }),
      ),
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/siwe/challenge`, {
          body: JSON.stringify({ address: 'alice' }),
          headers: { origin },
          method: 'POST',
        }),
      ),
      accounts.handler.fetch(
        new Request(`${origin}/accounts/auth/siwe/verify`, {
          body: JSON.stringify({ message: 'hello' }),
          headers: { origin },
          method: 'POST',
        }),
      ),
    ])

    expect(responses.map((response) => response.status)).toMatchInlineSnapshot(`
      [
        403,
        403,
        400,
        400,
      ]
    `)
  })

  test('POST /siwe verifies as POST /siwe/verify does, so `siwe({ auth })` on the page names both routes with one path', async () => {
    const accounts = siweInstance()
    const account = privateKeyToAccount(generatePrivateKey())

    const challenge = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )
    const { message } = (await challenge.json()) as { message: string }
    const verify = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe`, {
        body: JSON.stringify({
          address: account.address,
          message,
          signature: await account.signMessage({ message }),
        }),
        headers: { cookie: cookies(challenge), origin },
        method: 'POST',
      }),
    )
    const sid = cookies(verify).match(/__Host-tempo-id\.sid=([^;]+)/)?.[1]

    expect(verify.status).toBe(200)
    expect(await verify.json()).toEqual({
      session: { account: account.address, method: 'siwe' },
    })
    expect(await accounts.backend.get({ id: sid! })).toMatchObject({
      address: account.address,
      method: 'siwe',
    })
    // Without the token mode, the session's ID reads only from its cookie.
    expect(
      await accounts.session.get(
        new Request(`${origin}/v1/notes`, {
          headers: { authorization: `Bearer ${sid}` },
        }),
      ),
    ).toBeUndefined()
    expect(
      await accounts.session.get(
        new Request(`${origin}/v1/notes`, {
          headers: { cookie: `__Host-tempo-id.sid=${sid}` },
        }),
      ),
    ).toMatchObject({ address: account.address, method: 'siwe' })
  })

  describe('in the token mode', () => {
    const api = 'https://api.example.com'

    test("signs in from the page on the plugin's origin without a cookie, and the bearer token reads and ends the session", async () => {
      const accounts = tokenInstance()
      const account = privateKeyToAccount(generatePrivateKey())

      const preflight = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/siwe/challenge`, {
          headers: {
            'access-control-request-headers': 'content-type',
            'access-control-request-method': 'POST',
            origin,
          },
          method: 'OPTIONS',
        }),
      )
      const challenge = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/siwe/challenge`, {
          body: '{}',
          headers: { 'content-type': 'application/json', origin },
          method: 'POST',
        }),
      )
      const issued = (await challenge.json()) as { id: string; message: string }
      const verify = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/siwe`, {
          body: JSON.stringify({
            address: account.address,
            id: issued.id,
            message: issued.message,
            signature: await account.signMessage({ message: issued.message }),
          }),
          headers: { 'content-type': 'application/json', origin },
          method: 'POST',
        }),
      )
      const verified = (await verify.json()) as { token: string }
      const authorization = `Bearer ${verified.token}`
      const read = await accounts.session.get(
        new Request(`${api}/v1/notes`, { headers: { authorization } }),
      )
      const page = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/session`, {
          headers: { authorization, origin },
        }),
      )
      const logout = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/logout`, {
          headers: { authorization, origin },
          method: 'POST',
        }),
      )
      const ended = await accounts.session.get(
        new Request(`${api}/v1/notes`, { headers: { authorization } }),
      )

      expect({
        headers: Object.fromEntries(preflight.headers),
        status: preflight.status,
      }).toEqual({
        headers: {
          'access-control-allow-headers': 'authorization, content-type, dpop',
          'access-control-allow-methods': 'POST',
          'access-control-allow-origin': origin,
          'access-control-max-age': '600',
          vary: 'origin',
        },
        status: 204,
      })
      expect(challenge.headers.getSetCookie()).toEqual([])
      expect(challenge.headers.get('access-control-allow-origin')).toBe(origin)
      expect(Object.keys(issued)).toEqual(['id', 'message'])
      // The message names the page's origin, which Tempo ID compares with the app's redirect URI.
      expect(issued.message).toMatch(/^app\.example\.com wants you to sign in/)
      expect(issued.message).toContain('URI: https://app.example.com')
      expect(verify.headers.getSetCookie()).toEqual([])
      expect(verify.headers.get('access-control-allow-origin')).toBe(origin)
      expect(verified).toEqual({
        session: { account: account.address, method: 'siwe' },
        token: issued.id,
      })
      expect(read).toMatchObject({ address: account.address, method: 'siwe' })
      expect(await page.json()).toEqual({
        session: { account: account.address, method: 'siwe' },
      })
      expect(page.headers.get('access-control-allow-origin')).toBe(origin)
      expect(logout.status).toBe(204)
      expect(ended).toBeUndefined()
    })

    test("POST /logout refuses the plugin's origin for a request with the cookie and a bearer token, keeps the cookie's session, and ends it from the routes' own origin", async () => {
      const accounts = tokenInstance()
      const { id } = await accounts.backend.save({ session: session() })
      const logout = (from: string) =>
        accounts.handler.fetch(
          new Request(`${api}/accounts/auth/logout`, {
            headers: {
              authorization: `Bearer ${'A'.repeat(43)}`,
              cookie: `__Host-tempo-id.sid=${id}`,
              origin: from,
            },
            method: 'POST',
          }),
        )

      const page = await logout(origin)
      const kept = Boolean(await accounts.backend.get({ id }))
      const own = await logout(api)
      const ended = await accounts.backend.get({ id })

      expect({
        kept,
        page: page.status,
        set: page.headers.getSetCookie(),
      }).toMatchInlineSnapshot(`
        {
          "kept": true,
          "page": 403,
          "set": [],
        }
      `)
      expect({
        ended,
        own: own.status,
        set: own.headers.getSetCookie(),
      }).toMatchInlineSnapshot(`
        {
          "ended": undefined,
          "own": 204,
          "set": [
            "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
            "__Host-tempo-id.signed-out=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=34560000",
          ],
        }
      `)
    })

    test("refuses another origin, a body without the challenge's id, a spent id, and a bearer token of a Tempo ID session", async () => {
      const accounts = tokenInstance()
      const account = privateKeyToAccount(generatePrivateKey())
      const { id: tempoId } = await accounts.backend.save({
        session: session(),
      })
      const challenge = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/siwe/challenge`, {
          headers: { origin },
          method: 'POST',
        }),
      )
      const issued = (await challenge.json()) as { id: string; message: string }
      const signed = {
        address: account.address,
        message: issued.message,
        signature: await account.signMessage({ message: issued.message }),
      }
      const verify = (body: object) =>
        accounts.handler.fetch(
          new Request(`${api}/accounts/auth/siwe/verify`, {
            body: JSON.stringify(body),
            headers: { origin },
            method: 'POST',
          }),
        )

      const foreign = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/siwe/challenge`, {
          headers: { origin: 'https://evil.example' },
          method: 'POST',
        }),
      )
      const preflight = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/siwe/challenge`, {
          headers: { origin: 'https://evil.example' },
          method: 'OPTIONS',
        }),
      )
      const missing = await verify(signed)
      const first = await verify({ ...signed, id: issued.id })
      const spent = await verify({ ...signed, id: issued.id })
      const borrowed = await accounts.session.get(
        new Request(`${api}/v1/notes`, {
          headers: { authorization: `Bearer ${tempoId}` },
        }),
      )

      expect({
        allowed: foreign.headers.get('access-control-allow-origin'),
        status: foreign.status,
      }).toEqual({ allowed: null, status: 403 })
      expect(preflight.status).toBe(405)
      expect(missing.status).toBe(400)
      expect(first.status).toBe(200)
      expect({
        body: await spent.json(),
        status: spent.status,
      }).toMatchObject({ body: { error: 'invalid_request' }, status: 400 })
      expect(borrowed).toBeUndefined()
    })

    test("answers the client ID's origin without `origin`, and refuses another origin and the API's own host", async () => {
      const accounts = Accounts.create({
        chain: 4217,
        clientId: origin,
        handler: { basePath: '/accounts' },
        plugins: [
          backend({ store: Store.memory() }),
          siwe({ token: true }),
          viem({ transport: transport() }),
        ],
        url: 'http://127.0.0.1:9',
      })
      const challenge = (from: string) =>
        accounts.handler
          .fetch(
            new Request(`${api}/accounts/auth/siwe/challenge`, {
              headers: { origin: from },
              method: 'POST',
            }),
          )
          .then(async (response) => ({
            allowed: response.headers.get('access-control-allow-origin'),
            domain: response.ok
              ? parseSiweMessage(
                  ((await response.json()) as { message: string }).message,
                ).domain
              : undefined,
            status: response.status,
          }))

      const results = await Promise.all([
        challenge(origin),
        challenge('https://evil.example'),
        challenge(api),
      ])

      expect(results).toMatchInlineSnapshot(`
        [
          {
            "allowed": "https://app.example.com",
            "domain": "app.example.com",
            "status": 200,
          },
          {
            "allowed": null,
            "domain": undefined,
            "status": 403,
          },
          {
            "allowed": null,
            "domain": undefined,
            "status": 403,
          },
        ]
      `)
    })

    test("refuses a key authorization without the sign-in's access token, since any app may set its witness, and spends the challenge", async () => {
      const accounts = tokenInstance()
      const account = privateKeyToAccount(generatePrivateKey())
      const challenge = await accounts.handler.fetch(
        new Request(`${api}/accounts/auth/siwe/challenge`, {
          headers: { origin },
          method: 'POST',
        }),
      )
      const issued = (await challenge.json()) as { id: string; message: string }
      const verify = (body: object) =>
        accounts.handler.fetch(
          new Request(`${api}/accounts/auth/siwe`, {
            body: JSON.stringify(body),
            headers: { origin },
            method: 'POST',
          }),
        )

      const refused = await verify({
        address: account.address,
        id: issued.id,
        keyAuthorization: { witness: '0x00' },
        message: issued.message,
      })
      const spent = await verify({
        address: account.address,
        id: issued.id,
        message: issued.message,
        signature: await account.signMessage({ message: issued.message }),
      })

      expect({
        body: await refused.json(),
        status: refused.status,
      }).toMatchObject({ body: { error: 'access_denied' }, status: 403 })
      expect(spent.status).toBe(400)
    })

    test("issues the message on the body's chain among the plugin's chains, and of each of the plugin's origins, and refuses another chain, also one that the viem plugin resolves", async () => {
      const other = 'https://www.example.com'
      const accounts = tokenInstance({
        chains: [4217, 42431],
        origins: [origin, other],
      })
      const challenge = (body: unknown, from = origin, instance = accounts) =>
        instance.handler.fetch(
          new Request(`${api}/accounts/auth/siwe/challenge`, {
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json', origin: from },
            method: 'POST',
          }),
        )

      const testnet = await challenge({ chainId: 42431 })
      const second = await challenge({}, other)
      const unknown = await challenge({ chainId: 1 })
      // Without `chains`, a sign-in on another Tempo chain than the instance's is refused, since an
      // account's configuration there may hold a key that the instance's chain retired.
      const elsewhere = await challenge(
        { chainId: 42431 },
        origin,
        tokenInstance(),
      )
      const malformed = await challenge({ chainId: '42431' })

      expect(((await testnet.json()) as { message: string }).message).toContain(
        'Chain ID: 42431',
      )
      const { message } = (await second.json()) as { message: string }
      expect(second.headers.get('access-control-allow-origin')).toBe(other)
      expect(message).toMatch(/^www\.example\.com wants you to sign in/)
      expect(message).toContain('URI: https://www.example.com')
      expect(message).toContain('Chain ID: 4217')
      expect({ body: await unknown.json(), status: unknown.status }).toEqual({
        body: {
          error: 'invalid_request',
          error_description:
            "Invalid chain: the app accepts no sign-in on this chain. Request a challenge on the app's chain.",
        },
        status: 400,
      })
      expect(elsewhere.status).toBe(400)
      expect({
        body: await malformed.json(),
        status: malformed.status,
      }).toMatchObject({ body: { error: 'invalid_request' }, status: 400 })
    })
  })

  test('serves no SIWE route without the siwe plugin', async () => {
    const accounts = instance()

    const response = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/siwe/challenge`, {
        headers: { origin },
        method: 'POST',
      }),
    )

    expect(response.status).toMatchInlineSnapshot(`404`)
  })
})

describe('session.get', () => {
  test("returns the session that the request's cookie names", async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })

    const [found, missing] = await Promise.all([
      accounts.session.get(
        new Request(origin, {
          headers: { cookie: `other=1; __Host-tempo-id.sid=${id}` },
        }),
      ),
      accounts.session.get(new Request(origin)),
    ])

    expect(found?.method === 'tempo-id' && found.user).toMatchInlineSnapshot(`
      {
        "email": "user@example.com",
        "id": "user_1",
      }
    `)
    expect(missing).toMatchInlineSnapshot(`undefined`)
  })

  test('returns undefined when a refresh without a response ends the session, as GET /session does', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        expiresAt: 0,
        refreshToken: 'refresh-token',
      }),
    })

    // Nothing listens at the URL, so the refresh of the expired access token and its resends receive
    // no response. Tempo ID may have rotated the refresh token, so the read ends the session.
    const read = await accounts.session
      .get(
        new Request(origin, {
          headers: { cookie: `__Host-tempo-id.sid=${id}` },
        }),
      )
      .catch((error: unknown) => error)

    expect(read).toMatchInlineSnapshot(`undefined`)
    expect(await store.getItem(`tempo-id:session:${id}`)).toMatchInlineSnapshot(
      `undefined`,
    )
  })
})

describe('authenticate', () => {
  const page = `${origin}/notes?tab=1`
  const navigate = {
    accept: 'text/html',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
  }

  test('returns the session that the cookie names', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })

    const result = await accounts.handler.authenticate(
      new Request(page, {
        headers: { ...navigate, cookie: `__Host-tempo-id.sid=${id}` },
      }),
    )

    expect(
      result.type === 'session' &&
        result.session.method === 'tempo-id' &&
        result.session.user,
    ).toMatchInlineSnapshot(`
      {
        "email": "user@example.com",
        "id": "user_1",
      }
    `)
  })

  test('deletes the cookie of an ended session on a silent page, so the next load reads no session', async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      getItem: (key) => (reads.push(key), memory.getItem(key)),
    })
    const accounts = instance({ store })
    const { id } = await accounts.backend.save({ session: session() })
    await accounts.backend.end({ id, revoke: false })
    reads.length = 0
    const cookie = `__Host-tempo-id.sid=${id}`
    const load = (cookie: string) =>
      accounts.handler.authenticate(
        new Request(page, { headers: { ...navigate, cookie } }),
        { mode: 'silent' },
      )

    const first = await load(cookie)
    const headers = first.type === 'signedOut' ? first.headers : undefined
    // The browser keeps the cookie, unless the first response deletes it.
    const jar = cookies(
      new Response(null, { headers: { 'set-cookie': cookie } }),
      new Response(null, { headers: headers ?? {} }),
    )
    const second = await load(jar)

    expect({
      cacheControl: headers?.get('cache-control'),
      first: first.type,
      reads: reads.filter((key) => key.startsWith('tempo-id:session:')).length,
      second: second.type,
      setCookie: headers?.getSetCookie(),
    }).toMatchInlineSnapshot(`
      {
        "cacheControl": "private, no-store",
        "first": "signedOut",
        "reads": 1,
        "second": "signedOut",
        "setCookie": [
          "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
      }
    `)
  })

  test('answers a fetch with the cookie of an ended session with 401, and deletes the cookie', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    await accounts.backend.end({ id, revoke: false })

    const result = await accounts.handler.authenticate(
      new Request(page, { headers: { cookie: `__Host-tempo-id.sid=${id}` } }),
    )
    const response = result.type === 'response' ? result.response : undefined

    expect({
      setCookie: response?.headers.getSetCookie(),
      status: response?.status,
    }).toMatchInlineSnapshot(`
      {
        "setCookie": [
          "__Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        ],
        "status": 401,
      }
    `)
  })

  test('keeps the cookie of an ended session while a sign-in that replaces it is in progress', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`),
    )
    await accounts.backend.end({ id, revoke: false })
    const sid = `__Host-tempo-id.sid=${id}`
    const authenticate = async (
      cookie: string,
      options: { silent: boolean },
    ) => {
      const { silent } = options
      const result = await accounts.handler.authenticate(
        new Request(page, {
          headers: { ...(silent ? navigate : {}), cookie },
        }),
        silent ? { mode: 'silent' } : {},
      )
      const headers =
        result.type === 'response' ? result.response.headers : result.headers
      return headers?.getSetCookie() ?? []
    }

    const redirect = `${sid}; ${cookies(login)}`
    const siwe = `${sid}; __Host-tempo-id.siwe=pending`
    const grant = `${sid}; __Secure-tempo-id-grant=grant`

    expect({
      grantFetch: await authenticate(grant, { silent: false }),
      redirectFetch: await authenticate(redirect, { silent: false }),
      redirectPage: await authenticate(redirect, { silent: true }),
      siweFetch: await authenticate(siwe, { silent: false }),
      siwePage: await authenticate(siwe, { silent: true }),
    }).toMatchInlineSnapshot(`
      {
        "grantFetch": [],
        "redirectFetch": [],
        "redirectPage": [],
        "siweFetch": [],
        "siwePage": [],
      }
    `)
  })

  test('answers 503 for a required page, and signed out for a silent one, when the store fails, and keeps the session', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    await database.exec(
      'create table tempo_id_store (key text primary key, value text not null, expires_at bigint);',
    )
    const accounts = instance({
      store: Store.postgres({
        query: (text, values) => database.query(text, [...values]),
      }),
    })
    const { id } = await accounts.backend.save({ session: session() })
    const held = `__Host-tempo-id.sid=${id}`
    const read = (
      cookie: string,
      options: Parameters<typeof accounts.handler.authenticate>[1],
    ) =>
      accounts.handler
        .authenticate(
          new Request(page, { headers: { ...navigate, cookie } }),
          options,
        )
        .then(
          async (result) =>
            result.type === 'response'
              ? [
                  result.response.status,
                  await result.response.json(),
                  result.response.headers.getSetCookie().length,
                ]
              : [result.type, result.headers?.getSetCookie().length ?? 0],
          (error: Error) => `throws ${error.name}`,
        )

    await database.exec(
      'alter table tempo_id_store rename column value to unavailable',
    )
    const failed = {
      required: await read(held, {}),
      requiredWithoutSession: await read('', {}),
      silent: await read(held, { mode: 'silent' }),
      silentForOrganization: await read(held, {
        mode: 'silent',
        organization: 'org_0123456789abcdefghijklmn',
      }),
      silentWithoutSession: await read('tempo-id-signed-in=1', {
        mode: 'silent',
      }),
    }
    await database.exec(
      'alter table tempo_id_store rename column unavailable to value',
    )
    const restored = await read(held, {})

    expect(failed).toMatchInlineSnapshot(`
      {
        "required": [
          503,
          {
            "error": "temporarily_unavailable",
          },
          0,
        ],
        "requiredWithoutSession": [
          503,
          {
            "error": "temporarily_unavailable",
          },
          0,
        ],
        "silent": [
          "signedOut",
          0,
        ],
        "silentForOrganization": [
          503,
          {
            "error": "temporarily_unavailable",
          },
          0,
        ],
        "silentWithoutSession": [
          "signedOut",
          0,
        ],
      }
    `)
    expect(restored).toMatchInlineSnapshot(`
      [
        "session",
        0,
      ]
    `)
  })

  test('keeps a session whose read is refused, and its cookie', async () => {
    const accounts = instance()
    // Another DPoP key binds the access token, so each read throws `invalid_dpop_proof`.
    const accessToken = [
      { alg: 'ES256', typ: 'at+jwt' },
      { cnf: { jkt: 'thumbprint' } },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const load = async (options: { silent: boolean }) => {
      const { silent } = options
      const { id } = await accounts.backend.save({
        session: Session.from({
          ...session(),
          accessToken,
          expiresAt: 0,
          refreshToken: 'refresh-token',
        }),
      })
      const result = await accounts.handler.authenticate(
        new Request(page, {
          headers: {
            ...(silent ? navigate : {}),
            cookie: `__Host-tempo-id.sid=${id}`,
          },
        }),
        silent ? { mode: 'silent' } : {},
      )
      const headers =
        result.type === 'response' ? result.response.headers : result.headers
      return {
        // A read of an ended session returns `undefined` instead.
        read: await accounts.backend
          .get({ id })
          .catch((error: Accounts.RequestError) => error.reason),
        setCookie: headers?.getSetCookie() ?? [],
        type: result.type,
      }
    }

    expect({
      fetch: await load({ silent: false }),
      page: await load({ silent: true }),
    }).toMatchInlineSnapshot(`
      {
        "fetch": {
          "read": "invalid_dpop_proof",
          "setCookie": [],
          "type": "response",
        },
        "page": {
          "read": "invalid_dpop_proof",
          "setCookie": [],
          "type": "signedOut",
        },
      }
    `)
  })

  test('redirects a navigation without a session to Tempo ID, with no access key and no prompt, back to the page', async () => {
    const accounts = instance({ accessKey: { expiry: 3600 } })

    const result = await accounts.handler.authenticate(
      new Request(page, { headers: navigate }),
    )
    const response = result.type === 'response' ? result.response : undefined
    const location = new URL(response!.headers.get('location')!)

    expect(response!.status).toMatchInlineSnapshot(`302`)
    expect(location.origin + location.pathname).toMatchInlineSnapshot(
      `"http://127.0.0.1:9/oauth2/authorize"`,
    )
    expect(
      ['key_authorization', 'prompt', 'request_uri'].map((name) =>
        location.searchParams.get(name),
      ),
    ).toMatchInlineSnapshot(`
      [
        null,
        null,
        null,
      ]
    `)
    expect(
      response!.headers.getSetCookie().map(masked)[0],
    ).toMatchInlineSnapshot(
      `"__Host-tempo-id.pending.<id>=<start>:%2Fnotes%3Ftab%3D1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600"`,
    )
  })

  test('names organization in the session grant exchange, and in the redirect after a refused exchange, such as with sso_required', async () => {
    const organization = 'org_0123456789abcdefghijklmn'
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        const fields = new URLSearchParams(body)
        requests.push(
          `${request.url} ${fields.get('organization')} ${fields.get('session_grant')}`,
        )
        response.writeHead(403, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: 'access_denied',
            error_description:
              'SSO required: the organization requires enterprise SSO. Sign in through the redirect.',
            meta: { organization },
            reason: 'sso_required',
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as { port: number }
    const accounts = Accounts.create({
      clientId: origin,
      clientSecret: 'secret',
      handler: { basePath: '/accounts' },
      plugins: [backend({ store: Store.memory() })],
      url: `http://127.0.0.1:${port}`,
    })

    const result = await accounts.handler.authenticate(
      new Request(page, {
        headers: { ...navigate, cookie: `${BackendCookie.grant}=grant` },
      }),
      { organization, sessionGrant: true },
    )
    const response = result.type === 'response' ? result.response : undefined
    const location = new URL(response!.headers.get('location')!)

    expect(requests).toMatchInlineSnapshot(`
      [
        "/oauth2/token org_0123456789abcdefghijklmn grant",
      ]
    `)
    expect(response!.status).toMatchInlineSnapshot(`302`)
    expect(location.pathname).toMatchInlineSnapshot(`"/oauth2/authorize"`)
    expect(location.searchParams.get('organization')).toMatchInlineSnapshot(
      `"org_0123456789abcdefghijklmn"`,
    )
  })

  test('names organization in a silent sign-in with prompt=none', async () => {
    const accounts = instance()

    const result = await accounts.handler.authenticate(
      new Request(page, {
        headers: { ...navigate, cookie: 'tempo-id-signed-in=1' },
      }),
      { mode: 'silent', organization: 'org_0123456789abcdefghijklmn' },
    )
    const response = result.type === 'response' ? result.response : undefined
    const location = new URL(response!.headers.get('location')!)

    expect(
      ['organization', 'prompt'].map((name) => location.searchParams.get(name)),
    ).toMatchInlineSnapshot(`
      [
        "org_0123456789abcdefghijklmn",
        "none",
      ]
    `)
  })

  test('signs in again on a page with accessKey for a session without an access key, such as of a silent sign-in', async () => {
    const accounts = instance()
    const accessKey = { expiry: '1d' } as const
    const { id } = await accounts.backend.save({ session: session() })
    const sid = `__Host-tempo-id.sid=${id}`
    const authenticate = async (
      headers: Record<string, string>,
      options: Parameters<typeof accounts.handler.authenticate>[1],
    ) => {
      const result = await accounts.handler.authenticate(
        new Request(headers.cookie ? `${page}&error=access_denied` : page, {
          headers: { cookie: sid, ...headers },
        }),
        options,
      )
      if (result.type !== 'response') return result.type
      const location = result.response.headers.get('location')
      if (!location) return `${result.response.status}`
      const requested = new URL(location).searchParams.has('key_authorization')
      return `${result.response.status} ${requested ? 'with' : 'without'} an access key`
    }

    expect({
      bearer: await authenticate(
        { authorization: 'Bearer token' },
        { accessKey },
      ),
      fetch: await authenticate({}, { accessKey }),
      page: await authenticate(navigate, { accessKey }),
      pageOfRefusal: await authenticate(
        { ...navigate, cookie: `${sid}; __Host-tempo-id.failed=1` },
        { accessKey },
      ),
      pageWithoutAccessKey: await authenticate(navigate, {}),
      silentPage: await authenticate(navigate, { accessKey, mode: 'silent' }),
    }).toMatchInlineSnapshot(`
      {
        "bearer": "signedOut",
        "fetch": "401",
        "page": "302 with an access key",
        "pageOfRefusal": "401",
        "pageWithoutAccessKey": "session",
        "silentPage": "session",
      }
    `)
    // The session stays until the callback of the new sign-in replaces it.
    expect((await accounts.backend.get({ id }))?.method).toMatchInlineSnapshot(
      `"tempo-id"`,
    )
  })

  test('keeps a session without an access key on a page whose accessKey function returns none, and signs in again for the organization of the session', async () => {
    const accounts = instance()
    const plain = await accounts.backend.save({ session: session() })
    const scoped = await accounts.backend.save({
      session: Session.from({
        ...session(),
        user: {
          email: 'user@example.com',
          id: 'user_1',
          organization: { id: 'org_aaaaaaaaaaaaaaaaaaaaaaaa', role: 'admin' },
        },
      }),
    })
    const authenticate = async (
      id: string,
      options: Parameters<typeof accounts.handler.authenticate>[1],
    ) => {
      const result = await accounts.handler.authenticate(
        new Request(page, {
          headers: { ...navigate, cookie: `__Host-tempo-id.sid=${id}` },
        }),
        options,
      )
      if (result.type !== 'response') return result.type
      const location = new URL(result.response.headers.get('location') ?? '')
      return `${result.response.status} for ${location.searchParams.get('organization')}`
    }

    expect({
      none: await authenticate(plain.id, { accessKey: () => undefined }),
      organization: await authenticate(scoped.id, {
        accessKey: () => ({ expiry: '1d' }),
      }),
    }).toMatchInlineSnapshot(`
      {
        "none": "session",
        "organization": "302 for org_aaaaaaaaaaaaaaaaaaaaaaaa",
      }
    `)
  })

  test("checks a session without an access key with prompt=none, and names no organization, after Tempo ID's presence mark changes, unless the page names the organization or the session has none", async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({
      session: Session.from({
        ...session(),
        user: {
          email: 'user@example.com',
          id: 'user_1',
          organization: { id: 'org_aaaaaaaaaaaaaaaaaaaaaaaa', role: 'admin' },
        },
      }),
    })
    const plain = await accounts.backend.save({ session: session() })
    const authenticate = async (
      saved: string,
      options: { organization?: string; session?: string } = {},
    ) => {
      const result = await accounts.handler.authenticate(
        new Request(page, {
          headers: {
            ...navigate,
            cookie: `__Host-tempo-id.sid=${options.session ?? id}; tempo-id-signed-in=b; __Host-tempo-id.presence=${saved}`,
          },
        }),
        { accessKey: { expiry: '1d' }, organization: options.organization },
      )
      if (result.type !== 'response') return result.type
      const { searchParams } = new URL(result.response.headers.get('location')!)
      return ['organization', 'prompt'].map((name) => searchParams.get(name))
    }

    expect({
      changed: await authenticate('a'),
      named: await authenticate('a', {
        organization: 'org_aaaaaaaaaaaaaaaaaaaaaaaa',
      }),
      none: await authenticate('a', { session: plain.id }),
      same: await authenticate('b'),
    }).toMatchInlineSnapshot(`
      {
        "changed": [
          null,
          "none",
        ],
        "named": [
          "org_aaaaaaaaaaaaaaaaaaaaaaaa",
          null,
        ],
        "none": [
          null,
          null,
        ],
        "same": [
          "org_aaaaaaaaaaaaaaaaaaaaaaaa",
          null,
        ],
      }
    `)
  })

  test('returns a stored session only for its organization, signs in again for another or none, and checks a switch of the Tempo ID session without one', async () => {
    const accounts = instance()
    const member = await accounts.backend.save({
      session: Session.from({
        ...session(),
        user: {
          email: 'user@example.com',
          id: 'user_1',
          organization: { id: 'org_aaaaaaaaaaaaaaaaaaaaaaaa', role: 'admin' },
        },
      }),
    })
    const plain = await accounts.backend.save({ session: session() })
    const authenticate = (cookie: string, organization: string) =>
      accounts.handler.authenticate(
        new Request(page, { headers: { ...navigate, cookie } }),
        { organization },
      )

    const results = await Promise.all([
      authenticate(
        `__Host-tempo-id.sid=${member.id}`,
        'org_aaaaaaaaaaaaaaaaaaaaaaaa',
      ),
      authenticate(
        `__Host-tempo-id.sid=${member.id}`,
        'org_bbbbbbbbbbbbbbbbbbbbbbbb',
      ),
      authenticate(
        `__Host-tempo-id.sid=${plain.id}`,
        'org_aaaaaaaaaaaaaaaaaaaaaaaa',
      ),
      authenticate(
        `__Host-tempo-id.sid=${member.id}; tempo-id-signed-in=b`,
        'org_aaaaaaaaaaaaaaaaaaaaaaaa',
      ),
    ])
    // A request that the handler leaves signed out reaches the route, which reads the cookie's
    // session with `session.get`, so another organization's session ends first, and the request
    // repeats without its cookie: a bearer request, and a fetch on a silent page.
    const leftSignedOut = await Promise.all(
      (
        [
          ['bearer', `__Host-tempo-id.sid=${member.id}`, {}],
          ['bearer', '', {}],
          [
            'silent',
            `__Host-tempo-id.sid=${member.id}; __Host-tempo-id.checked=1`,
            { mode: 'silent' },
          ],
        ] as const
      ).map(async ([kind, cookie, options]) => {
        const result = await accounts.handler.authenticate(
          new Request(page, {
            headers:
              kind === 'bearer'
                ? { authorization: 'Bearer token', cookie }
                : { cookie },
          }),
          { organization: 'org_bbbbbbbbbbbbbbbbbbbbbbbb', ...options },
        )
        if (result.type !== 'response') return result.type
        return `${result.response.status} ${result.response.headers.get('location')} ${result.response.headers.getSetCookie().join()}`
      }),
    )

    expect(
      results.map((result) => {
        if (result.type !== 'response') return result.type
        const location = new URL(result.response.headers.get('location')!)
        return `${location.pathname} organization=${location.searchParams.get('organization')} prompt=${location.searchParams.get('prompt')}`
      }),
    ).toMatchInlineSnapshot(`
      [
        "session",
        "/oauth2/authorize organization=org_bbbbbbbbbbbbbbbbbbbbbbbb prompt=null",
        "/oauth2/authorize organization=org_aaaaaaaaaaaaaaaaaaaaaaaa prompt=null",
        "/oauth2/authorize organization=null prompt=none",
      ]
    `)
    // A path that starts with `//` repeats at its own URL, on the app's origin.
    const stray = await accounts.backend.save({ session: session() })
    const doubleSlash = await accounts.handler.authenticate(
      new Request(`${origin}//evil.example/path`, {
        headers: { cookie: `__Host-tempo-id.sid=${stray.id}` },
      }),
      { mode: 'silent', organization: 'org_bbbbbbbbbbbbbbbbbbbbbbbb' },
    )

    expect(leftSignedOut).toMatchInlineSnapshot(`
      [
        "307 /notes?tab=1 __Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "signedOut",
        "307 /notes?tab=1 __Host-tempo-id.sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
    expect(
      doubleSlash.type === 'response'
        ? doubleSlash.response.headers.get('location')
        : doubleSlash,
    ).toMatchInlineSnapshot(`"/.//evil.example/path"`)
  })

  test('scopes the mark of a refused silent sign-in to its organization, so other organizations sign in silently', async () => {
    const accounts = instance()
    const authenticate = async (cookie: string, organization: string) => {
      const result = await accounts.handler.authenticate(
        new Request(page, { headers: { ...navigate, cookie } }),
        { mode: 'silent', organization },
      )
      if (result.type !== 'response') return result.type
      const location = new URL(result.response.headers.get('location')!)
      return `prompt=${location.searchParams.get('prompt')} organization=${location.searchParams.get('organization')}`
    }
    const start = await accounts.handler.authenticate(
      new Request(page, {
        headers: { ...navigate, cookie: 'tempo-id-signed-in=1' },
      }),
      { mode: 'silent', organization: 'org_bbbbbbbbbbbbbbbbbbbbbbbb' },
    )
    const started = start.type === 'response' ? start.response : undefined
    const state = new URL(started!.headers.get('location')!).searchParams.get(
      'state',
    )

    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(started!) } },
      ),
    )
    const cookie = `${cookies(started!, callback)}; tempo-id-signed-in=1`
    // A refusal for org A as well keeps org B's mark.
    const startA = await accounts.handler.authenticate(
      new Request(page, { headers: { ...navigate, cookie } }),
      { mode: 'silent', organization: 'org_aaaaaaaaaaaaaaaaaaaaaaaa' },
    )
    const startedA = startA.type === 'response' ? startA.response : undefined
    const stateA = new URL(startedA!.headers.get('location')!).searchParams.get(
      'state',
    )
    const callbackA = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=login_required&state=${stateA}`,
        { headers: { cookie: `${cookie}; ${cookies(startedA!)}` } },
      ),
    )
    const both = `${cookies(startedA!, callbackA)}; tempo-id-signed-in=1`
    const results = [
      await authenticate(cookie, 'org_bbbbbbbbbbbbbbbbbbbbbbbb'),
      await authenticate(both, 'org_aaaaaaaaaaaaaaaaaaaaaaaa'),
      await authenticate(both, 'org_bbbbbbbbbbbbbbbbbbbbbbbb'),
      await authenticate(both, 'org_cccccccccccccccccccccccc'),
      await authenticate(
        '__Host-tempo-id.checked=1; tempo-id-signed-in=1',
        'org_aaaaaaaaaaaaaaaaaaaaaaaa',
      ),
    ]

    expect(
      [callback, callbackA].flatMap((response) =>
        response.headers
          .getSetCookie()
          .filter((value) => value.startsWith('__Host-tempo-id.checked')),
      ),
    ).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.checked=org_bbbbbbbbbbbbbbbbbbbbbbbb; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=60",
        "__Host-tempo-id.checked=org_bbbbbbbbbbbbbbbbbbbbbbbb.org_aaaaaaaaaaaaaaaaaaaaaaaa; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600",
      ]
    `)
    expect(results).toMatchInlineSnapshot(`
      [
        "signedOut",
        "signedOut",
        "signedOut",
        "prompt=none organization=org_cccccccccccccccccccccccc",
        "signedOut",
      ]
    `)
  })

  test('pushes the request with par, or with an access key of an app that pushes, and without both does not', async () => {
    const accounts = Accounts.create({
      clientId: origin,
      clientSecret: 'secret',
      handler: { basePath: '/accounts' },
      plugins: [backend({ store: Store.memory() })],
      url: 'http://127.0.0.1:9',
    })

    const results = await Promise.all(
      [{}, { par: true }, { accessKey: { expiry: 3600 } }].map((options) =>
        accounts.handler
          .authenticate(new Request(page, { headers: navigate }), options)
          .then(
            (result) =>
              result.type === 'response' &&
              `${result.response.status} ${new URL(result.response.headers.get('location') ?? 'http://127.0.0.1:9/no-location').pathname}`,
            (error: unknown) => (error as Error).name,
          ),
      ),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        "302 /oauth2/authorize",
        "503 /no-location",
        "Accounts.RequestError",
      ]
    `)
  })

  test('answers 401 to a request that is no navigation, such as a fetch or a frame, and sets no cookie', async () => {
    const accounts = instance()

    const responses = await Promise.all(
      [
        { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' },
        { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' },
        { accept: 'application/json' },
      ].map(async (headers) => {
        const result = await accounts.handler.authenticate(
          new Request(page, { headers }),
        )
        return result.type === 'response' ? result.response : undefined
      }),
    )

    expect(
      await Promise.all(
        responses.map(async (response) => [
          response!.status,
          (await response!.json()) as unknown,
          response!.headers.getSetCookie(),
        ]),
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          401,
          {
            "error": "login_required",
            "error_description": "Missing session: the request names no session of the app. Sign in, then send the request again.",
          },
          [],
        ],
        [
          401,
          {
            "error": "login_required",
            "error_description": "Missing session: the request names no session of the app. Sign in, then send the request again.",
          },
          [],
        ],
        [
          401,
          {
            "error": "login_required",
            "error_description": "Missing session: the request names no session of the app. Sign in, then send the request again.",
          },
          [],
        ],
      ]
    `)
  })

  test('answers a page that a refused sign-in returned to with a 401 page, and redirects from an error that no refusal set, unless the browser sends no cookie', async () => {
    const accounts = instance()
    const start = await accounts.handler.authenticate(
      new Request(page, { headers: navigate }),
    )
    const started = start.type === 'response' ? start.response : undefined
    const state = new URL(started!.headers.get('location')!).searchParams.get(
      'state',
    )
    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
        { headers: { cookie: cookies(started!) } },
      ),
    )

    const returned = await accounts.handler.authenticate(
      new Request(`${origin}${callback.headers.get('location')}`, {
        headers: { ...navigate, cookie: cookies(started!, callback) },
      }),
    )
    const typed = await accounts.handler.authenticate(
      new Request(`${page}&error=access_denied`, {
        headers: { ...navigate, cookie: 'theme=dark' },
      }),
    )
    const cookieless = await accounts.handler.authenticate(
      new Request(`${page}&error=invalid_request`, { headers: navigate }),
    )
    const foreign = await accounts.handler.authenticate(
      new Request(`${origin}//evil.example/?error=x`, { headers: navigate }),
    )

    expect([
      callback.headers.get('location'),
      returned.type === 'response' && [
        returned.response.status,
        await returned.response.text(),
      ],
      typed.type === 'response' && typed.response.status,
      cookieless.type === 'response' && cookieless.response.status,
      foreign.type === 'response' &&
        (await foreign.response.text()).match(/href="([^"]*)"/)?.[1],
    ]).toMatchInlineSnapshot(`
      [
        "/notes?tab=1&error=access_denied",
        [
          401,
          "<!doctype html><meta charset="utf-8"><title>Sign-in</title><p>The sign-in did not finish.</p><p><a href="/notes?tab=1">Sign in again</a></p>",
        ],
        302,
        401,
        "/",
      ]
    `)
  })

  test("passes the handler's own routes and a request with an Authorization header, so the route reads its session", async () => {
    const accounts = Accounts.create({
      clientId: origin,
      handler: { basePath: '/accounts', relay: true },
      plugins: [
        backend({ store: Store.memory() }),
        relay({ apiKey: 'tempo:sk:test', verify: false }),
      ],
      url: 'http://127.0.0.1:9',
    })

    const results = await Promise.all(
      [
        new Request(`${origin}/accounts/auth/callback?code=code&state=state`, {
          headers: navigate,
        }),
        new Request(`${origin}/accounts/auth/login`, { headers: navigate }),
        new Request(`${origin}/accounts/relay`, {
          headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' },
          method: 'OPTIONS',
        }),
        new Request(page, {
          headers: {
            authorization: 'Bearer token',
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
          },
        }),
      ].map((request) => accounts.handler.authenticate(request)),
    )

    expect(results.map((result) => result.type)).toMatchInlineSnapshot(`
      [
        "signedOut",
        "signedOut",
        "signedOut",
        "signedOut",
      ]
    `)
  })

  test('asks for prompt=login after a sign-out from the app in authenticate, and not in GET /login, which a user starts', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    const logout = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/logout`, {
        headers: { cookie: `__Host-tempo-id.sid=${id}`, origin },
        method: 'POST',
      }),
    )

    const result = await accounts.handler.authenticate(
      new Request(page, { headers: { ...navigate, cookie: cookies(logout) } }),
    )
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login`, {
        headers: { cookie: cookies(logout) },
      }),
    )
    const silent = await accounts.handler.authenticate(
      new Request(page, {
        headers: {
          ...navigate,
          cookie: `${cookies(logout)}; tempo-id-signed-in=1`,
        },
      }),
      { mode: 'silent' },
    )

    expect(
      [result.type === 'response' ? result.response : undefined, login].map(
        (response) =>
          new URL(response!.headers.get('location')!).searchParams.get(
            'prompt',
          ),
      ),
    ).toMatchInlineSnapshot(`
      [
        "login",
        null,
      ]
    `)
    expect(silent).toMatchInlineSnapshot(`
      {
        "type": "signedOut",
      }
    `)
  })

  test("checks a live session with prompt=none on a navigation after Tempo ID's presence mark changes, once for each mark", async () => {
    const accounts = instance({ accessKey: { expiry: 3600 } })
    const { id } = await accounts.backend.save({ session: session() })
    const sid = `__Host-tempo-id.sid=${id}`

    const [changed, saved, unmarked, fetched, oversized] = await Promise.all(
      [
        { cookie: `${sid}; tempo-id-signed-in=b`, headers: navigate },
        {
          cookie: `${sid}; tempo-id-signed-in=b; __Host-tempo-id.presence=b`,
          headers: navigate,
        },
        { cookie: sid, headers: navigate },
        {
          cookie: `${sid}; tempo-id-signed-in=b`,
          headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' },
        },
        // No Tempo ID writes a mark this long, and its copy would not fit a cookie.
        {
          cookie: `${sid}; tempo-id-signed-in=${'a'.repeat(4073)}`,
          headers: navigate,
        },
      ].map((entry) =>
        accounts.handler.authenticate(
          new Request(page, {
            headers: { ...entry.headers, cookie: entry.cookie },
          }),
        ),
      ),
    )
    const response = changed?.type === 'response' ? changed.response : undefined
    const location = new URL(response!.headers.get('location')!)

    expect([
      location.searchParams.get('prompt'),
      location.searchParams.get('key_authorization'),
      ...response!.headers
        .getSetCookie()
        .filter((cookie) => !cookie.startsWith('__Host-tempo-id.pending'))
        .map(masked),
    ]).toMatchInlineSnapshot(`
      [
        "none",
        null,
        "__Host-tempo-id.return=%2Fnotes%3Ftab%3D1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-id.dialog=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        "__Host-tempo-id.switch=<id>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        "__Host-tempo-id.presence=b; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
      ]
    `)
    expect([saved, unmarked, fetched, oversized].map((result) => result?.type))
      .toMatchInlineSnapshot(`
        [
          "session",
          "session",
          "session",
          "session",
        ]
      `)
  })

  test("returns to the page once with the mark saved after the start of a check fails, ends an earlier check's switch cookie, and then renders the session", async () => {
    const memory = Store.memory()
    const accounts = instance({
      store: Store.from({
        ...memory,
        setItem: (key, value, options) =>
          key.startsWith('tempo-id:pending:')
            ? Promise.reject(new Error('The store refused the write.'))
            : memory.setItem(key, value, options),
      }),
    })
    const { id } = await accounts.backend.save({ session: session() })
    const cookie = `__Host-tempo-id.sid=${id}; tempo-id-signed-in=b; __Host-tempo-id.switch=earlier`

    const [start, foreign] = await Promise.all(
      [page, `${origin}//evil.example/x`].map((url) =>
        accounts.handler.authenticate(
          new Request(url, { headers: { ...navigate, cookie } }),
        ),
      ),
    )
    const response = start?.type === 'response' ? start.response : undefined
    const again = await accounts.handler.authenticate(
      new Request(page, {
        headers: { ...navigate, cookie: `${cookie}; ${cookies(response!)}` },
      }),
    )

    expect([
      response!.status,
      response!.headers.get('location'),
      ...response!.headers.getSetCookie(),
    ]).toMatchInlineSnapshot(`
      [
        302,
        "/notes?tab=1",
        "__Host-tempo-id.presence=b; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=60",
        "__Host-tempo-id.switch=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      ]
    `)
    expect(again.type).toMatchInlineSnapshot(`"session"`)
    // A path that starts with `//` returns to the app's own `/`, never to another origin.
    expect(
      foreign?.type === 'response' && foreign.response.headers.get('location'),
    ).toMatchInlineSnapshot(`"/"`)
  })

  test('keeps the session after a refused check of a changed presence mark, and checks it again only after the next change', async () => {
    const accounts = instance()
    const { id } = await accounts.backend.save({ session: session() })
    const cookie = `__Host-tempo-id.sid=${id}; tempo-id-signed-in=b`
    const start = await accounts.handler.authenticate(
      new Request(page, { headers: { ...navigate, cookie } }),
    )
    const started = start.type === 'response' ? start.response : undefined
    const state = new URL(started!.headers.get('location')!).searchParams.get(
      'state',
    )

    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=login_required&state=${state}`,
        { headers: { cookie: `${cookie}; ${cookies(started!)}` } },
      ),
    )
    const visit = (presence: string) =>
      accounts.handler.authenticate(
        new Request(page, {
          headers: {
            ...navigate,
            cookie: `__Host-tempo-id.sid=${id}; ${cookies(started!, callback)}; tempo-id-signed-in=${presence}`,
          },
        }),
      )
    const [same, next] = await Promise.all([visit('b'), visit('c')])

    expect(callback.headers.get('location')).toMatchInlineSnapshot(
      `"/notes?tab=1"`,
    )
    expect(
      callback.headers
        .getSetCookie()
        .some((value) => value.startsWith('__Host-tempo-id.sid=')),
    ).toMatchInlineSnapshot(`false`)
    expect([same.type, next.type]).toMatchInlineSnapshot(`
      [
        "session",
        "response",
      ]
    `)
  })

  test('silent: renders signed out without a hint cookie, and redirects with prompt=none and no access key with one', async () => {
    const accounts = instance({ accessKey: { expiry: 3600 } })

    const [without, signedIn, account, unhinted] = await Promise.all(
      [
        { cookie: '', hint: true },
        { cookie: 'tempo-id-signed-in=1', hint: true },
        {
          cookie: 'tempo-id-account=0x0000000000000000000000000000000000000001',
          hint: true,
        },
        { cookie: '', hint: false },
      ].map((entry) =>
        accounts.handler.authenticate(
          new Request(page, { headers: { ...navigate, cookie: entry.cookie } }),
          { hint: entry.hint, mode: 'silent' },
        ),
      ),
    )

    expect(without).toMatchInlineSnapshot(`
      {
        "type": "signedOut",
      }
    `)
    expect(
      [signedIn, account, unhinted].map((result) => {
        const response =
          result?.type === 'response' ? result.response : undefined
        const location = new URL(response!.headers.get('location')!)
        return [
          location.searchParams.get('prompt'),
          location.searchParams.get('key_authorization'),
          masked(response!.headers.getSetCookie()[0]!),
        ]
      }),
    ).toMatchInlineSnapshot(`
      [
        [
          "none",
          null,
          "__Host-tempo-id.pending.<id>=<start>~:%2Fnotes%3Ftab%3D1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        ],
        [
          "none",
          null,
          "__Host-tempo-id.pending.<id>=<start>~:%2Fnotes%3Ftab%3D1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        ],
        [
          "none",
          null,
          "__Host-tempo-id.pending.<id>=<start>~:%2Fnotes%3Ftab%3D1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
        ],
      ]
    `)
  })

  test('silent: a callback with login_required returns to the page without error, and the browser stays checked', async () => {
    const accounts = instance()
    const start = await accounts.handler.authenticate(
      new Request(page, {
        headers: { ...navigate, cookie: 'tempo-id-signed-in=1' },
      }),
      { mode: 'silent' },
    )
    const started = start.type === 'response' ? start.response : undefined
    const state = new URL(started!.headers.get('location')!).searchParams.get(
      'state',
    )

    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=login_required&state=${state}`,
        { headers: { cookie: cookies(started!) } },
      ),
    )
    const again = await accounts.handler.authenticate(
      new Request(page, {
        headers: {
          ...navigate,
          cookie: `${cookies(started!, callback)}; tempo-id-signed-in=1`,
        },
      }),
      { mode: 'silent' },
    )

    expect(callback.headers.get('location')).toMatchInlineSnapshot(
      `"/notes?tab=1"`,
    )
    expect(
      callback.headers
        .getSetCookie()
        .filter((cookie) => cookie.startsWith('__Host-tempo-id.checked')),
    ).toMatchInlineSnapshot(`
      [
        "__Host-tempo-id.checked=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600",
      ]
    `)
    expect(again).toMatchInlineSnapshot(`
      {
        "type": "signedOut",
      }
    `)
  })

  test('silent: a callback with another refusal, such as server_error, returns to the page without error, and checks the browser for a minute, so it does not loop', async () => {
    const accounts = instance()
    const start = await accounts.handler.authenticate(
      new Request(page, {
        headers: { ...navigate, cookie: 'tempo-id-signed-in=1' },
      }),
      { mode: 'silent' },
    )
    const started = start.type === 'response' ? start.response : undefined
    const state = new URL(started!.headers.get('location')!).searchParams.get(
      'state',
    )

    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=server_error&state=${state}`,
        { headers: { cookie: cookies(started!) } },
      ),
    )

    const again = await accounts.handler.authenticate(
      new Request(page, {
        headers: {
          ...navigate,
          cookie: `${cookies(started!, callback)}; tempo-id-signed-in=1`,
        },
      }),
      { mode: 'silent' },
    )

    expect([
      callback.headers.get('location'),
      callback.headers
        .getSetCookie()
        .filter((cookie) =>
          /^__Host-tempo-id\.(checked|failed)=1/.test(cookie),
        ),
      again.type,
    ]).toMatchInlineSnapshot(`
      [
        "/notes?tab=1",
        [
          "__Host-tempo-id.checked=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=60",
        ],
        "signedOut",
      ]
    `)
  })

  test('silent: renders a page signed out when a store of an earlier release drops prompt=none, and redirects for a custom store that names it only in its URL', async () => {
    /** Returns the result of a silent `authenticate` on a store whose `start` returns only `id` and `url`. */
    async function silent(options: { drop: boolean }) {
      const accounts = Accounts.create({
        clientId: origin,
        handler: { basePath: '/accounts' },
        plugins: [
          backend({
            sessions: () => {
              const sessions = BackendSessions.create(
                Accounts.from({ clientId: origin, url: 'http://127.0.0.1:9' }),
                { store: Store.memory() },
              )
              // An object of an earlier release builds the request without `prompt`. A custom
              // store keeps it in the URL. Neither returns it.
              return {
                ...sessions,
                async start(parameters) {
                  const { prompt, ...rest } = parameters ?? {}
                  const { id, url } = await sessions.start(
                    options.drop ? rest : { ...rest, prompt },
                  )
                  return { id, url }
                },
              }
            },
          }),
        ],
        url: 'http://127.0.0.1:9',
      })
      const result = await accounts.handler.authenticate(
        new Request(page, {
          headers: { ...navigate, cookie: 'tempo-id-signed-in=1' },
        }),
        { mode: 'silent' },
      )
      return result.type === 'response'
        ? new URL(result.response.headers.get('location')!).searchParams.get(
            'prompt',
          )
        : result.type
    }

    const results = [
      await silent({ drop: true }),
      await silent({ drop: false }),
    ]

    expect(results).toMatchInlineSnapshot(`
      [
        "signedOut",
        "none",
      ]
    `)
  })

  test('secret: seals the sign-in into its cookie, writes nothing to the store, redeems a refusal through it, and redeems nothing with a changed cookie', async () => {
    const store = Store.memory()
    const accounts = Accounts.create({
      clientId: origin,
      handler: { basePath: '/accounts' },
      plugins: [
        backend({ secret: 'a-secret-of-at-least-32-characters!', store }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const start = await accounts.handler.authenticate(
      new Request(page, { headers: navigate }),
    )
    const started = start.type === 'response' ? start.response : undefined
    const state = new URL(started!.headers.get('location')!).searchParams.get(
      'state',
    )
    const pending = started!.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('__Host-tempo-id.pending.'))!
    const id = pending.slice(
      '__Host-tempo-id.pending.'.length,
      pending.indexOf('='),
    )
    // The last base64url character may hold only padding bits, so the change takes the one before it.
    const changed = cookies(started!).replace(/.(?=.(?:;|$))/, (character) =>
      character === 'A' ? 'B' : 'A',
    )

    const callback = (cookie: string) =>
      accounts.handler.fetch(
        new Request(
          `${origin}/accounts/auth/callback?error=access_denied&state=${state}`,
          { headers: { cookie } },
        ),
      )
    const tampered = await callback(changed)
    const refused = await callback(cookies(started!))

    expect({
      parts: pending.split(';')[0]!.split(':').length,
      refused: refused.headers.get('location'),
      stored: await store.getItem(`tempo-id:pending:${id}`),
      tampered: tampered.headers.get('location') ?? tampered.status,
    }).toMatchInlineSnapshot(`
      {
        "parts": 4,
        "refused": "/notes?tab=1&error=access_denied",
        "stored": undefined,
        "tampered": 200,
      }
    `)
  })

  test('secret: refuses a secret below 32 characters', () => {
    const error = (() => {
      try {
        backend({ secret: 'short', store: Store.memory() })
        return undefined
      } catch (error) {
        return String(error)
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `"TypeError: Invalid \`secret\`: it holds 5 characters, below 32. Use at least 32 random characters, such as from \`openssl rand -base64 32\`."`,
    )
  })

  test('returnTo: a sign-in returns to returnTo, a refused silent sign-in to the page, and a path on another origin to /', async () => {
    const accounts = instance()
    const login = `${origin}/login`
    async function refuse(
      options: Backend.authenticate.Options & { error: string },
    ) {
      const { error, ...rest } = options
      const start = await accounts.handler.authenticate(
        new Request(login, {
          headers: { ...navigate, cookie: 'tempo-id-signed-in=1' },
        }),
        rest,
      )
      const started = start.type === 'response' ? start.response : undefined
      const state = new URL(started!.headers.get('location')!).searchParams.get(
        'state',
      )
      const callback = await accounts.handler.fetch(
        new Request(
          `${origin}/accounts/auth/callback?error=${error}&state=${state}`,
          { headers: { cookie: cookies(started!) } },
        ),
      )
      return callback.headers.get('location')
    }

    const locations = [
      await refuse({ error: 'access_denied', returnTo: '/dashboard' }),
      await refuse({
        error: 'login_required',
        mode: 'silent',
        returnTo: '/dashboard',
      }),
      await refuse({
        error: 'access_denied',
        returnTo: 'https://evil.example/dashboard',
      }),
    ]

    expect(locations).toMatchInlineSnapshot(`
      [
        "/dashboard?error=access_denied",
        "/login",
        "/?error=access_denied",
      ]
    `)
  })

  test('returnTo: a refused silent sign-in of a page with a long query returns to /, and its cookie fits', async () => {
    const accounts = instance()
    const start = await accounts.handler.authenticate(
      new Request(`${origin}/login?data=${'a'.repeat(5000)}`, {
        headers: { ...navigate, cookie: 'tempo-id-signed-in=1' },
      }),
      { mode: 'silent', returnTo: '/dashboard' },
    )
    const started = start.type === 'response' ? start.response : undefined
    const state = new URL(started!.headers.get('location')!).searchParams.get(
      'state',
    )
    const pending = started!.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('__Host-tempo-id.pending.'))!

    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=login_required&state=${state}`,
        { headers: { cookie: cookies(started!) } },
      ),
    )

    expect({
      fits: pending.split(';')[0]!.length < 4096,
      location: callback.headers.get('location'),
    }).toMatchInlineSnapshot(`
      {
        "fits": true,
        "location": "/",
      }
    `)
  })

  test('a callback with login_required of a sign-in that GET /login started still returns error', async () => {
    const accounts = instance()
    const login = await accounts.handler.fetch(
      new Request(`${origin}/accounts/auth/login?returnTo=/notes`),
    )
    const state = new URL(login.headers.get('location')!).searchParams.get(
      'state',
    )

    const callback = await accounts.handler.fetch(
      new Request(
        `${origin}/accounts/auth/callback?error=login_required&state=${state}`,
        { headers: { cookie: cookies(login) } },
      ),
    )

    expect(callback.headers.get('location')).toMatchInlineSnapshot(
      `"/notes?error=login_required"`,
    )
  })

  test('throws without the backend plugin', async () => {
    const accounts = Accounts.create({
      clientId: origin,
      url: 'http://127.0.0.1:9',
    })

    await expect(
      accounts.handler.authenticate(new Request(page, { headers: navigate })),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: Missing plugin: \`handler.authenticate\` needs the \`backend\` plugin. Add \`backend()\` to \`plugins\`.]`,
    )
  })
})

/** Returns the `Cookie` header that a browser sends after `response`'s `Set-Cookie` headers. */
/** Returns the `Cookie` header of a browser that received the cookies of `responses` in order. */
function cookies(...responses: readonly Response[]) {
  const jar = new Map<string, string>()
  for (const response of responses)
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';')
      const index = pair.indexOf('=')
      const value = pair.slice(index + 1)
      if (value) jar.set(pair.slice(0, index), value)
      else jar.delete(pair.slice(0, index))
    }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

/** Returns a `Set-Cookie` value with the session ID and the start of a sign-in in progress masked. */
function masked(cookie: string) {
  return cookie
    .replace(
      /^(__Host-[\w-]+\.pending\.)[\w-]+=([0-9a-z]+(?=[!~:]))?/,
      (_, prefix: string, start?: string) =>
        `${prefix}<id>=${start ? '<start>' : ''}`,
    )
    .replace(/^(__Host-[\w-]+\.pending=)[\w-]+/, '$1<id>')
    .replace(/^(__Host-tempo-id\.switch=)[\w-]+/, '$1<id>')
}

/**
 * Returns an instance whose routes sit under `/auth`, with its sessions in `store` or a memory store,
 * at a Tempo ID URL where nothing listens.
 */
function instance(
  options: Pick<
    Accounts.create.Options,
    'accessKey' | 'clientAssertion' | 'clientSecret'
  > & {
    store?: Store.Store | undefined
  } = {},
) {
  const { store, ...rest } = options

  return Accounts.create({
    ...rest,
    clientId: origin,
    handler: { basePath: '/accounts' },
    plugins: [backend({ store: store ?? Store.memory() })],
    url: 'http://127.0.0.1:9',
  })
}

/**
 * Starts a sign-in of the dialog in the process `own`, beside the process `other`, each on its store.
 * Returns both, the session ID, the cookies, the paths of the requests to Tempo ID, and a function
 * that sends the callback to `own`.
 */
async function redirecting(
  options: NonNullable<Parameters<typeof issuer>[0]> & {
    other: Store.Store
    own: Store.Store
  },
) {
  const { requests, url } = await issuer(options)
  const [other, own] = [options.other, options.own].map((store) =>
    Accounts.create({
      accessKey: false,
      clientId: origin,
      handler: { basePath: '/accounts' },
      plugins: [backend({ store })],
      url,
    }),
  )
  const login = await own!.handler.fetch(
    new Request(`${origin}/accounts/auth/login`, {
      headers: { origin },
      method: 'POST',
    }),
  )
  const started = (await login.json()) as { url: string }
  const state = new URL(started.url).searchParams.get('state')
  const cookie = cookies(login)
  return {
    callback: () =>
      own!.handler.fetch(
        new Request(`${origin}/accounts/auth/callback`, {
          body: JSON.stringify({
            url: `${origin}/accounts/auth/callback?code=code&state=${state}`,
          }),
          headers: { cookie, origin },
          method: 'POST',
        }),
      ),
    cookie,
    id: cookie.match(/__Host-tempo-id\.pending=([^;]+)/)![1]!,
    other: other!,
    own: own!,
    requests,
  }
}

/**
 * Starts a local Tempo ID until the test ends, which redeems each code once `options.token` resolves,
 * answers each pushed request once `options.par` resolves, and answers each revocation with the status
 * of `options.revoke`, or 200. Returns its URL, the path of each request that it received, and the
 * `state` of each pushed request.
 */
async function issuer(
  options: {
    par?: (() => Promise<void>) | undefined
    revoke?: (() => number) | undefined
    token?: (() => Promise<void>) | undefined
  } = {},
) {
  const requests: string[] = []
  const states: (string | null)[] = []
  const server = Http.createServer((request, response) => {
    requests.push(request.url!)
    if (request.url === '/oauth2/par') {
      void Promise.all([Consumers.text(request), options.par?.()]).then(
        ([body]) => {
          states.push(new URLSearchParams(body).get('state'))
          response.writeHead(201, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ expires_in: 60, request_uri: 'urn:1' }))
        },
      )
      return
    }
    request.resume()
    if (request.url === '/oauth2/revoke') {
      response.writeHead(options.revoke?.() ?? 200).end('{}')
      return
    }
    const claims = Base64.fromString(
      JSON.stringify({
        aud: origin,
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: url,
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )
    void (options.token?.() ?? Promise.resolve()).then(() => {
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          access_token: 'access-token',
          expires_in: 600,
          id_token: `e30.${claims}.signature`,
          refresh_token: 'refresh-token',
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  )
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { requests, states, url }
}

/** Returns an instance whose routes sit under `/console/auth`, with the cookies of `cookie`. */
function scopedInstance(cookie: backend.Options['cookie']) {
  return Accounts.create({
    clientId: origin,
    handler: { basePath: '/console' },
    plugins: [backend({ cookie, store: Store.memory() })],
    url: 'http://127.0.0.1:9',
  })
}

/**
 * Returns an instance of the `siwe` plugin's token mode, for the pages on `options.origins`, or on
 * {@link origin}, which accepts sign-ins on `options.chains`, or on its chain.
 */
function tokenInstance(
  options: {
    chains?: readonly number[] | undefined
    origins?: readonly string[] | undefined
  } = {},
) {
  return Accounts.create({
    chain: 4217,
    clientId: origin,
    handler: { basePath: '/accounts' },
    plugins: [
      backend({ store: Store.memory() }),
      siwe({
        chains: options.chains,
        origin: options.origins ?? origin,
        token: true,
      }),
      viem({ transport: transport() }),
    ],
    url: 'http://127.0.0.1:9',
  })
}

/**
 * Returns an instance with the `siwe` plugin, whose routes sit under `/auth`, at a Tempo ID URL
 * where nothing listens, on the chain of `transport`. Each account signs with a secp256k1 key.
 * The chain answers each read of a config commitment once `options.read` resolves. The sessions
 * live in `options.store`, which defaults to a new `Store.memory()`.
 */
function siweInstance(
  options: {
    read?: (() => Promise<void>) | undefined
    store?: Store.Store | undefined
  } = {},
) {
  const { read, store = Store.memory() } = options
  return Accounts.create({
    chain: 4217,
    clientId: origin,
    handler: { basePath: '/accounts' },
    plugins: [
      backend({ store }),
      siwe(),
      viem({ transport: transport({ read }) }),
    ],
    url: 'http://127.0.0.1:9',
  })
}

/**
 * Returns the transport of a scripted chain whose accounts hold no config commitment, so an owner
 * key signs for its account. The chain answers the read of a config commitment with zero, once
 * `options.read` resolves, and no other request.
 */
function transport(options: { read?: (() => Promise<void>) | undefined } = {}) {
  return custom(
    {
      async request(args: { method: string; params?: unknown }) {
        const [call] = (args.params ?? []) as [{ to?: string }?]
        const read =
          args.method === 'eth_call' &&
          call?.to?.toLowerCase() ===
            '0xaacc000000000000000000000000000000000000'
        if (!read) throw new Error('No node listens.')
        await options.read?.()
        return `0x${'00'.repeat(32)}`
      },
    },
    { retryCount: 0 },
  )
}

/** Returns a session without an access key or a refresh token, so its end sends no revocation. */
function session() {
  return Session.from({
    accessToken: 'access-token',
    expiresAt: Date.now() + 60 * 60 * 1000,
    user: { email: 'user@example.com', id: 'user_1' },
  })
}

describe('callbackStatus', () => {
  const cases = [
    { code: 'invalid_grant', expected: 400, signedIn: true, status: 400 },
    { code: 'rate_limited', expected: 429, signedIn: true, status: 429 },
    { code: 'server_error', expected: 503, signedIn: true, status: 500 },
    { code: 'server_error', expected: 503, signedIn: true, status: 600 },
    { code: 'server_error', expected: 503, signedIn: true, status: 0 },
    { code: 'server_error', expected: 503, signedIn: true, status: 200 },
    { code: 'redirect_refused', expected: 503, signedIn: true, status: 0 },
    { code: 'server_error', expected: 400, signedIn: false, status: 0 },
    { code: 'access_denied', expected: 400, signedIn: false, status: 0 },
  ] as const

  for (const entry of cases)
    test(`${entry.code} with status ${entry.status}${entry.signedIn ? ' after sign-in' : ''} answers ${entry.expected}`, () => {
      const refusal = new Accounts.RequestError({
        code: entry.code,
        message: entry.code,
        signedIn: entry.signedIn,
        status: entry.status,
      })

      expect(Backend.callbackStatus(refusal)).toBe(entry.expected)
    })
})

describe('loginStatus', () => {
  const cases = [
    { code: 'invalid_client', expected: 401, status: 401 },
    { code: 'invalid_target', expected: 400, status: 400 },
    { code: 'server_error', expected: 503, status: 408 },
    { code: 'rate_limited', expected: 503, status: 429 },
    { code: 'server_error', expected: 503, status: 500 },
    { code: 'server_error', expected: 503, status: 200 },
    { code: 'server_error', expected: 503, status: 0 },
  ] as const

  for (const entry of cases)
    test(`${entry.code} with status ${entry.status} answers ${entry.expected}`, () => {
      const refusal = new Accounts.RequestError({
        code: entry.code,
        message: entry.code,
        status: entry.status,
      })

      expect(Backend.loginStatus(refusal)).toBe(entry.expected)
    })
})
