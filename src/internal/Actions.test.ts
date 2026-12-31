/**
 * Tests `Actions.fetch` and `Actions.authorize` without a server: the URL that a request outside a
 * page names, the DPoP token that no key of the instance binds, the refusal of an access key, and the
 * deadline of an authorization.
 * @module
 */
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Base64 } from 'ox'
import { describe, expect, onTestFinished, test, vi } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Store from '../Store.js'
import * as Actions from './Actions.js'
import * as Dpop from './Dpop.js'

describe('fetch', () => {
  test('throws for a relative URL outside a page, such as in React Native, and the parse error of a malformed absolute URL, before any request', async () => {
    const auth = Accounts.from({ clientId: 'client_test' })

    // A request that went out would reject with a parse error of another message.
    const errors = await Promise.all(
      ['/me', 'https://'].map((url) =>
        Actions.fetch(auth, { accessToken: 'access-token', url }).catch(
          (error: Error) => `${error.name}: ${error.message}`,
        ),
      ),
    )

    expect(errors).toMatchInlineSnapshot(`
      [
        "TypeError: Invalid URL: the URL is relative, and no page resolves it. Pass an absolute URL.",
        "TypeError: Invalid URL: the URL is malformed. Pass a valid absolute URL.",
      ]
    `)
  })

  test('throws a relative or malformed URL outside a page without the URL, whose userinfo, query, or fragment can hold a token', async () => {
    const auth = Accounts.from({ clientId: 'client_test' })
    const urls = [
      '/files?signature=secret#token=secret',
      '//user:secret@ api.example.com/files',
      'https://user:secret@[bad/files?signature=secret#token=secret',
      'https://user:prefix@secret@[bad/files',
      'https:///user:secret@[bad/files',
    ]

    const errors = await Promise.all(
      urls.map((url) =>
        Actions.fetch(auth, { accessToken: 'access-token', url }).then(
          () => 'resolved',
          (error: Error) =>
            JSON.stringify({
              ...error,
              message: error.message,
              name: error.name,
            }),
        ),
      ),
    )

    expect(
      errors.filter((error) => error.includes('secret')),
    ).toMatchInlineSnapshot(`[]`)
    expect(new Set(errors)).toMatchInlineSnapshot(`
      Set {
        "{"message":"Invalid URL: the URL is relative, and no page resolves it. Pass an absolute URL.","name":"TypeError"}",
        "{"message":"Invalid URL: the URL is malformed. Pass a valid absolute URL.","name":"TypeError"}",
      }
    `)
  })

  test('drops the access token at a redirect to another origin in a runtime whose fetch keeps it', async () => {
    const requests: string[] = []
    const record = (request: Http.IncomingMessage) =>
      requests.push(
        `${request.method} ${new URL(request.url ?? '/', 'http://x').pathname} authorization=${request.headers.authorization ?? '-'}`,
      )
    // Two ports of one host are two origins.
    const other = await listen((request, response) => {
      record(request)
      response.end('other')
    })
    const api = await listen((request, response) => {
      record(request)
      const url = new URL(request.url ?? '/', 'http://x')
      const status = Number(url.searchParams.get('status'))
      if (url.pathname === '/me') return response.end('api')
      response.writeHead(status, {
        location:
          url.pathname === '/same' ? '/me' : `${other}/other?status=${status}`,
      })
      response.end()
    })
    // Workers before the compatibility date 2025-09-01 keep `Authorization` at another origin.
    const miniflare = await worker([
      "import * as Accounts from '../Accounts.ts'",
      "import * as Actions from './Actions.ts'",
      'export default {',
      '  async fetch(request) {',
      "    const auth = Accounts.from({ clientId: 'https://app.example.com' })",
      '    const { method, url } = await request.json()',
      '    const response = await Actions.fetch(auth, {',
      "      accessToken: 'access-token',",
      "      init: { method, ...(method === 'POST' ? { body: 'body' } : {}) },",
      '      url,',
      '    })',
      '    return new Response(`${response.status} ${await response.text()}`)',
      '  },',
      '}',
    ])

    const responses: string[] = []
    for (const [method, url] of [
      ['GET', `${api}/same?status=302`],
      ...[301, 302, 303, 307, 308].map((status) => [
        'POST',
        `${api}/cross?status=${status}`,
      ]),
    ]) {
      const response = await miniflare.dispatchFetch('http://localhost/', {
        body: JSON.stringify({ method, url }),
        method: 'POST',
      })
      responses.push(await response.text())
    }

    expect({ requests, responses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /same authorization=Bearer access-token",
          "GET /me authorization=Bearer access-token",
          "POST /cross authorization=Bearer access-token",
          "GET /other authorization=-",
          "POST /cross authorization=Bearer access-token",
          "GET /other authorization=-",
          "POST /cross authorization=Bearer access-token",
          "GET /other authorization=-",
          "POST /cross authorization=Bearer access-token",
          "POST /other authorization=-",
          "POST /cross authorization=Bearer access-token",
          "POST /other authorization=-",
        ],
        "responses": [
          "200 api",
          "200 other",
          "200 other",
          "200 other",
          "200 other",
          "200 other",
        ],
      }
    `)
  }, 30_000)

  test('drops cookies and proxy credentials at a redirect to another origin, and keeps them at the same origin', async () => {
    const requests: string[] = []
    const record = (request: Http.IncomingMessage) =>
      requests.push(
        `${request.url} authorization=${request.headers.authorization ?? '-'} cookie=${request.headers.cookie ?? '-'} proxy-authorization=${request.headers['proxy-authorization'] ?? '-'}`,
      )
    // Two ports of one host are two origins.
    const other = await listen((request, response) => {
      record(request)
      response.end('other')
    })
    const api = await listen((request, response) => {
      record(request)
      response.writeHead(302, {
        location: request.url === '/same' ? '/cross' : `${other}/other`,
      })
      response.end()
    })
    const auth = Accounts.from({ clientId: 'https://app.example.com' })

    const response = await Actions.fetch(auth, {
      accessToken: 'access-token',
      init: {
        headers: {
          cookie: 'session=secret',
          'proxy-authorization': 'Basic secret',
        },
      },
      url: `${api}/same`,
    })

    expect({
      requests,
      response: `${response.status} ${await response.text()}`,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "/same authorization=Bearer access-token cookie=session=secret proxy-authorization=Basic secret",
          "/cross authorization=Bearer access-token cookie=session=secret proxy-authorization=Basic secret",
          "/other authorization=- cookie=- proxy-authorization=-",
        ],
        "response": "200 other",
      }
    `)
  })

  test('throws without the URL, and sends no request to the location, for a redirect to a URL with a username or password, or to another origin in same-origin mode', async () => {
    const requests: string[] = []
    // Two ports of one host are two origins.
    const other = await listen((request, response) => {
      requests.push(`other ${request.url}`)
      response.end('other')
    })
    const api = await listen((request, response) => {
      requests.push(`api ${request.url}`)
      if (request.url === '/me') return response.end('api')
      const location = {
        '/cross': `${other}/other`,
        '/same': '/me',
        '/userinfo': `http://user:secret@${new URL(other).host}/other`,
      }[request.url ?? '']
      response.writeHead(302, location ? { location } : {})
      response.end()
    })
    const auth = Accounts.from({ clientId: 'https://app.example.com' })

    const results = []
    for (const [path, init] of [
      ['/userinfo', {}],
      ['/cross', { mode: 'same-origin' }],
      ['/same', { mode: 'same-origin' }],
    ] as const)
      results.push(
        await Actions.fetch(auth, {
          accessToken: 'access-token',
          init,
          url: `${api}${path}`,
        }).then(
          async (response) => `${response.status} ${await response.text()}`,
          (error: Error) =>
            JSON.stringify({
              ...error,
              message: error.message,
              name: error.name,
            }),
        ),
      )

    expect({ requests, results }).toMatchInlineSnapshot(`
      {
        "requests": [
          "api /userinfo",
          "api /cross",
          "api /same",
          "api /me",
        ],
        "results": [
          "{"message":"Invalid redirect: the location holds a username or password. Send the request to the final URL without them.","name":"TypeError"}",
          "{"message":"Invalid redirect: the location is at another origin, and the mode is same-origin. Send the request to the final URL, or set \`mode\` to \`cors\`.","name":"TypeError"}",
          "200 api",
        ],
      }
    `)
  })

  test('applies the referrer policy of a redirect to the requests after it', async () => {
    const referrers: string[] = []
    // Two ports of one host are two origins.
    const other = await listen((request, response) => {
      referrers.push(request.headers.referer ?? '-')
      response.end('other')
    })
    const api = await listen((request, response) => {
      const policy = new URL(request.url ?? '/', 'http://x').searchParams.get(
        'policy',
      )
      response.writeHead(302, {
        location: `${other}/other`,
        ...(policy ? { 'referrer-policy': policy } : {}),
      })
      response.end()
    })
    const auth = Accounts.from({ clientId: 'https://app.example.com' })

    for (const policy of ['', 'no-referrer', 'origin', 'no-referrer, unknown'])
      await Actions.fetch(auth, {
        accessToken: 'access-token',
        init: {
          referrer: `${api}/page?token=secret`,
          referrerPolicy: 'unsafe-url',
        },
        url: `${api}/redirect?policy=${encodeURIComponent(policy)}`,
      })

    expect(referrers.map((referrer) => referrer.replace(api, '<api>')))
      .toMatchInlineSnapshot(`
        [
          "<api>/page?token=secret",
          "-",
          "<api>/",
          "-",
        ]
      `)
  })

  test('keeps the referrer that a redirect reduced or removed, also after a later redirect with unsafe-url', async () => {
    const referrers: string[] = []
    // Two ports of one host are two origins.
    const other = await listen((_, response) => {
      response.writeHead(302, {
        location: `${api}/end`,
        'referrer-policy': 'unsafe-url',
      })
      response.end()
    })
    const api: string = await listen((request, response) => {
      const url = new URL(request.url ?? '/', 'http://x')
      if (url.pathname === '/end') {
        referrers.push(request.headers.referer ?? '-')
        return response.end('api')
      }
      response.writeHead(302, {
        location: `${other}/other`,
        'referrer-policy': url.searchParams.get('policy') ?? '',
      })
      response.end()
    })
    const auth = Accounts.from({ clientId: 'https://app.example.com' })

    for (const policy of ['no-referrer', 'origin', 'unsafe-url'])
      await Actions.fetch(auth, {
        accessToken: 'access-token',
        init: {
          referrer: `${api}/page?token=secret`,
          referrerPolicy: 'unsafe-url',
        },
        url: `${api}/start?policy=${policy}`,
      })

    expect(referrers.map((referrer) => referrer.replace(api, '<api>')))
      .toMatchInlineSnapshot(`
        [
          "-",
          "<api>/",
          "<api>/page?token=secret",
        ]
      `)
  })

  test('sends no referrer policy after a redirect with one, if the caller set no referrer or referrer policy', async () => {
    const policies: string[] = []
    const fetch: typeof globalThis.fetch = (input, init) => {
      policies.push(init?.referrerPolicy ?? '-')
      return globalThis.fetch(input, init)
    }
    const api = await listen((request, response) => {
      if (request.url === '/me') return response.end('api')
      response.writeHead(302, { location: '/me', 'referrer-policy': 'origin' })
      response.end()
    })
    const auth = Accounts.from({ clientId: 'https://app.example.com', fetch })

    const response = await Actions.fetch(auth, {
      accessToken: 'access-token',
      url: `${api}/redirect`,
    })

    expect({
      policies,
      response: `${response.status} ${await response.text()}`,
    }).toMatchInlineSnapshot(`
      {
        "policies": [
          "-",
          "-",
        ],
        "response": "200 api",
      }
    `)
  })

  test('keeps the method and content headers of a GET at a 303, and makes a POST a GET without them', async () => {
    const requests: string[] = []
    const api = await listen((request, response) => {
      requests.push(
        `${request.method} ${request.url} content-type=${request.headers['content-type'] ?? '-'} content-language=${request.headers['content-language'] ?? '-'}`,
      )
      if (request.url === '/me') return response.end('api')
      response.writeHead(303, { location: '/me' })
      response.end()
    })
    const auth = Accounts.from({ clientId: 'https://app.example.com' })

    for (const method of ['GET', 'POST'])
      await Actions.fetch(auth, {
        accessToken: 'access-token',
        init: {
          ...(method === 'POST' ? { body: '{}' } : {}),
          headers: {
            'content-language': 'en',
            'content-type': 'application/json',
          },
          method,
        },
        url: `${api}/redirect`,
      })

    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /redirect content-type=application/json content-language=en",
        "GET /me content-type=application/json content-language=en",
        "POST /redirect content-type=application/json content-language=en",
        "GET /me content-type=- content-language=-",
      ]
    `)
  })

  test('checks `integrity` against the final response only, and sets `redirected` and the final URL after a redirect', async () => {
    // Two ports of one host are two origins.
    const other = await listen((_, response) => response.end('other'))
    const api = await listen((request, response) => {
      if (request.url === '/me') return response.end('api')
      response.writeHead(302, { location: `${other}/other` })
      response.end('redirect')
    })
    const auth = Accounts.from({ clientId: 'https://app.example.com' })
    const integrity = async (text: string) =>
      `sha256-${Base64.fromBytes(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))}`

    const results = []
    for (const [path, init] of [
      ['/redirect', { integrity: await integrity('other') }],
      [
        '/redirect',
        { integrity: `sha256-unknown ${await integrity('other')}` },
      ],
      ['/redirect', { integrity: await integrity('redirect') }],
      ['/me', { integrity: await integrity('api') }],
      ['/redirect', {}],
    ] as const)
      results.push(
        await Actions.fetch(auth, {
          accessToken: 'access-token',
          init,
          url: `${api}${path}`,
        }).then(
          async (response) => {
            const clone = response.clone()
            const describe = async (response: Response) =>
              `${response.status} ${await response.text()} redirected=${response.redirected} type=${response.type} url=${response.url.replace(other, '<other>').replace(api, '<api>')}`
            const [first, second] = await Promise.all([
              describe(response),
              describe(clone),
            ])
            return first === second ? first : `${first} clone: ${second}`
          },
          (error: Error) => `${error.name}: ${error.message}`,
        ),
      )

    expect(results).toMatchInlineSnapshot(`
      [
        "200 other redirected=true type=basic url=<other>/other",
        "200 other redirected=true type=basic url=<other>/other",
        "TypeError: Integrity mismatch: the response body matches no hash of \`integrity\`. Set \`integrity\` to a hash of the final response body.",
        "200 api redirected=false type=basic url=<api>/me",
        "200 other redirected=true type=basic url=<other>/other",
      ]
    `)
  })

  test('throws invalid_dpop_proof, and sends no request, for a DPoP token that no key or another key of the instance binds', async () => {
    const requests: string[] = []
    const fetch: typeof globalThis.fetch = (input, init) => {
      const headers = new Headers(init?.headers)
      requests.push(
        `${headers.get('authorization')?.split(' ')[0]} dpop=${headers.has('dpop')}`,
      )
      return globalThis.fetch(input, init)
    }
    const bound = await Dpop.create()
    // A DPoP token names the thumbprint of its key in `cnf.jkt`.
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt: Dpop.thumbprint(bound) }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const instances = [
      Accounts.from({ clientId: 'client_test', fetch }),
      Accounts.from({
        clientId: 'client_test',
        dpop: await Dpop.create(),
        fetch,
      }),
    ]

    // Nothing listens at the URL, so a request that went out rejects with a network error.
    const errors = await Promise.all(
      instances.map((auth) =>
        Actions.fetch(auth, {
          accessToken,
          url: 'http://127.0.0.1:9/me',
        }).catch((error: Accounts.RequestError) => error.reason ?? error.name),
      ),
    )

    expect({ errors, requests }).toMatchInlineSnapshot(`
      {
        "errors": [
          "invalid_dpop_proof",
          "invalid_dpop_proof",
        ],
        "requests": [],
      }
    `)
  })

  test('sends the request once more with the nonce of a `use_dpop_nonce` refusal of a DPoP token', async () => {
    const dpop = await Dpop.create()
    // A DPoP token names the thumbprint of its key in `cnf.jkt`.
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt: Dpop.thumbprint(dpop) }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const requests: unknown[] = []
    const auth = Accounts.from({
      clientId: 'client_test',
      dpop,
      // The API accepts only a proof with the nonce of its last response (RFC 9449 §9).
      fetch: async (input, init) => {
        const request = new Request(input, init)
        const proof = request.headers.get('dpop') ?? ''
        const { nonce } = JSON.parse(
          Base64.toString(proof.split('.')[1] ?? ''),
        ) as { nonce?: string | undefined }
        requests.push({ body: await request.text(), nonce })
        if (nonce === 'nonce-1') return Response.json({ ok: true })
        return Response.json(
          { error: 'use_dpop_nonce' },
          {
            headers: {
              'dpop-nonce': 'nonce-1',
              'www-authenticate': 'DPoP error="use_dpop_nonce"',
            },
            status: 401,
          },
        )
      },
    })

    const response = await Actions.fetch(auth, {
      accessToken,
      init: { body: 'note', method: 'POST' },
      url: 'https://api.example.com/notes',
    })

    expect({ requests, status: response.status }).toMatchInlineSnapshot(`
      {
        "requests": [
          {
            "body": "note",
            "nonce": undefined,
          },
          {
            "body": "note",
            "nonce": "nonce-1",
          },
        ],
        "status": 200,
      }
    `)
  })
  test('returns a Bearer nonce challenge without another DPoP request', async () => {
    const dpop = await Dpop.create()
    const payload = Base64.fromString(
      JSON.stringify({ cnf: { jkt: Dpop.thumbprint(dpop) } }),
      { pad: false, url: true },
    )
    const auth = Accounts.from({ clientId: 'client_test', dpop })
    const nonces = new Map<string, string>()
    let requests = 0
    const server = Http.createServer((_request, response) => {
      requests++
      response.writeHead(401, {
        'dpop-nonce': 'next',
        'www-authenticate':
          'DPoP realm="api", Bearer realm="other", error=use_dpop_nonce',
      })
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    try {
      const response = await Actions.fetch(auth, {
        accessToken: `e30.${payload}.signature`,
        nonces,
        url: `http://127.0.0.1:${port}/notes`,
      })

      expect(response.status).toMatchInlineSnapshot(`401`)
      expect(requests).toMatchInlineSnapshot(`1`)
      expect(nonces.size).toMatchInlineSnapshot(`0`)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('keeps the nonce of the API, and sends no request again, when a redirect to another origin names a nonce', async () => {
    const dpop = await Dpop.create()
    // A DPoP token names the thumbprint of its key in `cnf.jkt`.
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt: Dpop.thumbprint(dpop) }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const requests: string[] = []
    // Two ports of one host are two origins. The other origin has nonces of its own.
    const other = await listen((request, response) => {
      requests.push(`other ${request.method} ${request.url}`)
      response.writeHead(request.url === '/refused' ? 401 : 200, {
        'dpop-nonce': 'other-nonce',
        'www-authenticate': 'DPoP error="use_dpop_nonce"',
      })
      response.end()
    })
    const api = await listen((request, response) => {
      const proof = String(request.headers.dpop ?? '')
      const { nonce } = JSON.parse(
        Base64.toString(proof.split('.')[1] ?? ''),
      ) as { nonce?: string | undefined }
      requests.push(`api ${request.method} ${request.url} nonce=${nonce}`)
      if (nonce !== 'api-nonce')
        response.writeHead(401, {
          'dpop-nonce': 'api-nonce',
          'www-authenticate': 'DPoP error="use_dpop_nonce"',
        })
      else if (request.url !== '/me')
        response.writeHead(307, { location: `${other}${request.url}` })
      response.end()
    })
    const auth = Accounts.from({ clientId: 'client_test', dpop })
    const nonces = new Map<string, string>()

    const statuses: number[] = []
    for (const [method, path] of [
      ['GET', '/me'],
      ['GET', '/file'],
      ['GET', '/me'],
      ['POST', '/refused'],
      ['GET', '/me'],
    ] as const) {
      const response = await Actions.fetch(auth, {
        accessToken,
        init: { method },
        nonces,
        url: `${api}${path}`,
      })
      statuses.push(response.status)
    }

    // Only the first request learns the nonce of the API, so it alone goes twice.
    expect({ requests, statuses }).toMatchInlineSnapshot(`
      {
        "requests": [
          "api GET /me nonce=undefined",
          "api GET /me nonce=api-nonce",
          "api GET /file nonce=api-nonce",
          "other GET /file",
          "api GET /me nonce=api-nonce",
          "api POST /refused nonce=api-nonce",
          "other POST /refused",
          "api GET /me nonce=api-nonce",
        ],
        "statuses": [
          200,
          200,
          200,
          401,
          200,
        ],
      }
    `)
  })

  test.each([
    { name: 'a fetch', page: false, redirect: undefined },
    // React Native's fetch ignores `manual`.
    {
      name: 'a fetch that follows redirects itself',
      page: false,
      redirect: 'follow',
    },
    { name: 'the fetch of a page', page: true, redirect: undefined },
  ] as const)(
    'sends a request again with the nonce of the API after a redirect to the same origin, through $name, with requests sent to another host',
    async ({ page, redirect }) => {
      const dpop = await Dpop.create()
      // A DPoP token names the thumbprint of its key in `cnf.jkt`.
      const accessToken = [
        { alg: 'RS256', typ: 'at+jwt' },
        { cnf: { jkt: Dpop.thumbprint(dpop) }, sub: 'user_1' },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
      const requests: string[] = []
      const host = await listen((request, response) => {
        const proof = String(request.headers.dpop ?? '')
        const { nonce } = JSON.parse(
          Base64.toString(proof.split('.')[1] ?? ''),
        ) as { nonce?: string | undefined }
        requests.push(`${request.url} nonce=${nonce}`)
        if (request.url === '/old')
          response.writeHead(307, { location: '/new' })
        else if (nonce !== 'api-nonce')
          response.writeHead(401, {
            'dpop-nonce': 'api-nonce',
            'www-authenticate': 'DPoP error="use_dpop_nonce"',
          })
        response.end()
      })
      const auth = Accounts.from({
        clientId: 'client_test',
        dpop,
        async fetch(input, init) {
          const target = new URL(new URL(String(input)).pathname, host)
          return fetch(target, { ...init, ...(redirect ? { redirect } : {}) })
        },
      })
      const nonces = new Map<string, string>()
      if (page) {
        vi.stubGlobal('document', {})
        vi.stubGlobal('location', new URL('https://app.example.com'))
        onTestFinished(() => void vi.unstubAllGlobals())
      }

      const response = await Actions.fetch(auth, {
        accessToken,
        nonces,
        url: 'https://api.example.com/old',
      })

      expect({
        nonces: [...nonces],
        requests,
        status: response.status,
      }).toMatchInlineSnapshot(`
      {
        "nonces": [
          [
            "https://api.example.com",
            "api-nonce",
          ],
        ],
        "requests": [
          "/old nonce=undefined",
          "/new nonce=undefined",
          "/old nonce=api-nonce",
          "/new nonce=api-nonce",
        ],
        "status": 200,
      }
    `)
    },
  )

  test('sends no nonce to an API that names one in `DPoP-Nonce` without a `use_dpop_nonce` refusal', async () => {
    const dpop = await Dpop.create()
    // A DPoP token names the thumbprint of its key in `cnf.jkt`.
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt: Dpop.thumbprint(dpop) }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const nonces: (string | undefined)[] = []
    // The API accepts each proof, and names a nonce that it never requires (RFC 9449 §8.2).
    const server = Http.createServer((request, response) => {
      const proof = String(request.headers.dpop ?? '')
      const { nonce } = JSON.parse(
        Base64.toString(proof.split('.')[1] ?? ''),
      ) as { nonce?: string | undefined }
      nonces.push(nonce)
      response.writeHead(200, { 'dpop-nonce': 'nonce-1' })
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const auth = Accounts.from({ clientId: 'client_test', dpop })
    const map = new Map<string, string>()

    try {
      for (const _ of [1, 2])
        await Actions.fetch(auth, {
          accessToken,
          nonces: map,
          url: `http://127.0.0.1:${port}/notes`,
        })

      expect({ map: [...map], nonces }).toMatchInlineSnapshot(`
        {
          "map": [],
          "nonces": [
            undefined,
            undefined,
          ],
        }
      `)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('authorize', () => {
  test('uses the chain selected during the session check and drops an account after another switch during authorization', async () => {
    const chains: string[] = []
    const url = await listen((request, response) => {
      let body = ''
      request.on('data', (part) => {
        body += part
      })
      const answer = async () => {
        response.setHeader('content-type', 'application/json')
        if (request.url === '/v1/auth/session') {
          await accounts.switchChain({ chainId: 4217 })
          response.end(JSON.stringify({ user: { id: 'user' } }))
          return
        }
        chains.push(
          (JSON.parse(body) as { key_authorization: { chainId: string } })
            .key_authorization.chainId,
        )
        await accounts.switchChain({ chainId: 42431 })
        const claims = Base64.fromString(
          JSON.stringify({
            aud: 'client_test',
            exp: Math.floor(Date.now() / 1000) + 600,
            iss: url,
            sub: 'user',
          }),
          { pad: false, url: true },
        )
        const owner = '0x1234567890123456789012345678901234567890'
        response.end(
          JSON.stringify({
            tempo: [
              {
                address: owner,
                config: {
                  chainId: 4217,
                  owners: [{ owner, type: 'privy', weight: 1 }],
                  salt: `0x${'00'.repeat(32)}`,
                  threshold: 1,
                  version: '0x1',
                },
                realm: { id: 'default', name: 'Default' },
              },
            ],
            tokens: {
              access_token: 'access',
              expires_in: 600,
              id_token: `e30.${claims}.signature`,
              refresh_token: 'refresh',
            },
            type: 'tokens',
          }),
        )
      }
      request.on('end', () => {
        void answer().catch((error: Error) => response.destroy(error))
      })
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      redirectUri: 'https://app.example.com/callback',
      url,
    })
    const result = await Actions.authorize(accounts.config, {
      accessKey: { expiry: '1d', limits: [{ limit: '1', token: 'ousd' }] },
      check: true,
      passkey: 'skip',
    })
    expect({ chains, listed: result && 'account' in result })
      .toMatchInlineSnapshot(`
      {
        "chains": [
          "0x1079",
        ],
        "listed": false,
      }
    `)
  })

  test('validates and revokes at the original issuer when the instance changes during authorization', async () => {
    const requests: string[] = []
    const other = await listen((request, response) => {
      requests.push(`other ${request.url}`)
      response.end('{}')
    })
    let valid = true
    const original = await listen((request, response) => {
      request.resume()
      requests.push(`original ${request.url}`)
      response.setHeader('content-type', 'application/json')
      if (request.url === '/oauth2/revoke') {
        response.end('{}')
        return
      }
      auth.url = other
      auth.clientId = 'other'
      const claims = Base64.fromString(
        JSON.stringify({
          aud: 'client_test',
          exp: Math.floor(Date.now() / 1000) + 600,
          iss: valid ? original : other,
          sub: 'user',
        }),
        { pad: false, url: true },
      )
      response.end(
        JSON.stringify({
          tokens: {
            access_token: 'access',
            expires_in: 600,
            id_token: `e30.${claims}.signature`,
            refresh_token: 'refresh',
          },
          type: 'tokens',
        }),
      )
    })
    const auth = Accounts.from({
      clientId: 'client_test',
      redirectUri: 'https://app.example.com/callback',
      url: original,
    })
    const result = await Actions.authorize(auth, { check: false })
    expect(result?.user.id).toMatchInlineSnapshot(`"user"`)
    valid = false
    auth.url = original
    auth.clientId = 'client_test'
    await expect(
      Actions.authorize(auth, { check: false }),
    ).rejects.toMatchObject({ code: 'server_error' })
    expect(requests).toMatchInlineSnapshot(`
      [
        "original /v1/authorize",
        "original /v1/authorize",
        "original /oauth2/revoke",
      ]
    `)
  })

  test("returns no account for a keyless answer to `passkey: 'skip'` on an instance with account: false, and `account` as `undefined` for an empty list", async () => {
    const owner = '0x1234567890123456789012345678901234567890'
    const idToken = `e30.${Base64.fromString(
      JSON.stringify({
        aud: 'client_test',
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'http://127.0.0.1:9',
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )}.signature`
    const answer = (tempo: readonly unknown[]): typeof globalThis.fetch =>
      (() =>
        Promise.resolve(
          Response.json({
            tempo,
            tokens: {
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: 'refresh-token',
            },
            type: 'tokens',
          }),
        )) as typeof globalThis.fetch
    const account = {
      address: owner,
      config: {
        chainId: 4217,
        owners: [{ owner, type: 'privy', weight: 1 }],
        salt: `0x${'00'.repeat(32)}`,
        threshold: 1,
        version: '0x1',
      },
      realm: { id: 'default', name: 'Default' },
    }
    const accessKey = {
      expiry: '1d',
      limits: [{ limit: '1', token: 'ousd' }],
    } as const
    const authorize = (options: {
      account?: false
      tempo: readonly unknown[]
    }) =>
      Actions.authorize(
        Accounts.from({
          ...(options.account === false ? { account: false } : {}),
          clientId: 'client_test',
          fetch: answer(options.tempo),
          redirectUri: 'https://app.example.com/callback',
          url: 'http://127.0.0.1:9',
        }),
        { accessKey, check: false, passkey: 'skip' },
      )

    const [opted, listed, empty] = await Promise.all([
      authorize({ account: false, tempo: [account] }),
      authorize({ tempo: [account] }),
      authorize({ tempo: [] }),
    ])

    expect(
      [opted, listed, empty].map((result) => ({
        accessKey: result !== undefined && 'accessKey' in result,
        account:
          result && 'account' in result
            ? (result.account?.address ?? null)
            : 'absent',
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "accessKey": false,
          "account": "absent",
        },
        {
          "accessKey": false,
          "account": "0x1234567890123456789012345678901234567890",
        },
        {
          "accessKey": false,
          "account": null,
        },
      ]
    `)
  })

  test("authorizes a user without a Tempo Account without the access key with `passkey: 'skip'`, as a page's restore does after the user dismissed the passkey of the sign-in", async () => {
    // Tempo ID refuses an access key for a user whose passkey no browser created yet.
    const requests: string[] = []
    const url = await listen((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk))
      request.on('end', () => {
        response.setHeader('content-type', 'application/json')
        if (request.url !== '/v1/authorize') {
          requests.push(`${request.method} ${request.url}`)
          return response.end(JSON.stringify({ user: { id: 'user_1' } }))
        }
        const json = JSON.parse(body) as Record<string, unknown>
        const sent = json.key_authorization
          ? 'key_authorization'
          : `chain_id ${String(json.chain_id)}`
        requests.push(`${request.method} ${request.url} ${sent}`)
        if (json.key_authorization) {
          response.statusCode = 400
          return response.end(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'No Tempo Account.',
              reason: 'rejected',
            }),
          )
        }
        const claims = Base64.fromString(
          JSON.stringify({
            aud: 'client_test',
            email: 'user@example.com',
            exp: Math.floor(Date.now() / 1000) + 600,
            iss: url,
            sub: 'user_1',
          }),
          { pad: false, url: true },
        )
        response.end(
          JSON.stringify({
            tempo: [],
            tokens: {
              access_token: 'access-token',
              expires_in: 3600,
              id_token: `e30.${claims}.signature`,
              refresh_token: 'refresh-token',
            },
            type: 'tokens',
          }),
        )
      })
    })
    // The second response lists the accounts on the instance's chain, so no account read follows,
    // also for an access key of another chain.
    const accounts = Accounts.create({
      accessKey: {
        chainId: 4217,
        expiry: '1d',
        limits: [{ limit: '1', token: 'ousd' }],
      },
      chain: 42431,
      clientId: 'client_test',
      redirectUri: 'https://app.example.com/callback',
      store: Store.memory(),
      url,
    })

    const session = await accounts.session.get({ reauthorize: true })

    expect({
      accessKey: session?.accessKey ?? null,
      email: session?.user?.email,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "accessKey": null,
        "email": "user@example.com",
        "requests": [
          "GET /v1/auth/session",
          "POST /v1/authorize key_authorization",
          "POST /v1/authorize chain_id 42431",
        ],
      }
    `)
  })

  test('throws the refusal of an access key with empty limits, a passed expiry, or a malformed public key before any request, also without a session', async () => {
    const requests: string[] = []
    const fetch: typeof globalThis.fetch = (input, init) => {
      requests.push(String(input))
      return globalThis.fetch(input, init)
    }
    // Nothing listens at the URL, so a session check that went out rejects with `server_error`.
    const auth = Accounts.from({
      clientId: 'client_test',
      fetch,
      url: 'http://127.0.0.1:9',
    })

    const errors = await Promise.all(
      (
        [
          { expiry: '1d', limits: [] },
          { expiry: 1, limits: [{ limit: '1', token: 'ousd' }] },
          {
            expiry: '1d',
            limits: [{ limit: '1', token: 'ousd' }],
            publicKey: '0x1234',
          },
        ] as const
      ).map((accessKey) =>
        Actions.authorize(auth, { accessKey }).catch(
          (error: Accounts.RequestError) => [error.reason, error.status],
        ),
      ),
    )

    expect({ errors, requests }).toMatchInlineSnapshot(`
      {
        "errors": [
          [
            "empty_limits",
            0,
          ],
          [
            "expiry_passed",
            0,
          ],
          [
            "invalid_public_key",
            0,
          ],
        ],
        "requests": [],
      }
    `)
  })

  test('handles the rejection of a `checked` check that the call throws before it reads', async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)
    onTestFinished(() => {
      process.off('unhandledRejection', listener)
    })
    const auth = Accounts.from({
      clientId: 'client_test',
      url: 'http://127.0.0.1:9',
    })

    const error = await Actions.authorize(auth, {
      accessKey: { expiry: '1d', limits: [] },
      checked: {
        signedIn: Promise.reject(new Error('No response.')),
        url: auth.url,
      },
    }).catch((error: Accounts.RequestError) => error.reason)
    // Node reports an unhandled rejection before the next macrotask.
    await new Promise((resolve) => setImmediate(resolve))

    expect({ error, unhandled }).toMatchInlineSnapshot(`
      {
        "error": "empty_limits",
        "unhandled": [],
      }
    `)
  })

  test('follows no redirect in the session check', async () => {
    const requests: string[] = []
    const fetch: typeof globalThis.fetch = (input, init) => {
      requests.push(
        `${new URL(String(input)).pathname} redirect=${init?.redirect ?? 'follow'}`,
      )
      return globalThis.fetch(input, init)
    }
    // Nothing listens at the URL, so the session check rejects with `server_error`.
    const auth = Accounts.from({
      clientId: 'client_test',
      fetch,
      url: 'http://127.0.0.1:9',
    })

    await Actions.authorize(auth).catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "/v1/auth/session redirect=manual",
      ]
    `)
  })

  test('sends no chain_id without an access key on an instance with account: false, which reads no Tempo Account', async () => {
    const bodies: unknown[] = []
    const fetch: typeof globalThis.fetch = (input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return globalThis.fetch(input, init)
    }
    // Nothing listens at the URL, so the authorization rejects with `server_error` after its body
    // is recorded.
    const auth = Accounts.from({
      account: false,
      clientId: 'client_test',
      fetch,
      redirectUri: 'https://app.example.com/callback',
      url: 'http://127.0.0.1:9',
    })

    await Actions.authorize(auth, { check: false }).catch(() => undefined)

    expect(bodies).toMatchInlineSnapshot(`
      [
        {
          "client_id": "client_test",
          "redirect_uri": "https://app.example.com/callback",
          "scope": "openid email offline_access",
        },
      ]
    `)
  })

  test('throws RequestError with status 0 when the authorization receives no response, or no body, within its deadline', async () => {
    const requests: string[] = []
    const run = async (handler: Http.RequestListener) => {
      const server = Http.createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`)
        handler(request, response)
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      onTestFinished(() => {
        server.closeAllConnections()
        server.close()
      })
      const auth = Accounts.from({
        clientId: 'client_test',
        redirectUri: 'https://app.example.com/callback',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      })
      const started = Date.now()
      const error = await Actions.authorize(auth, { check: false }).catch(
        (error: unknown) => error,
      )
      return {
        error:
          error instanceof Accounts.RequestError
            ? { code: error.code, message: error.message, status: error.status }
            : String(error),
        timely: Date.now() - started < 27_000,
      }
    }

    const [silent, stalled] = await Promise.all([
      // Tempo ID accepts the authorization, and never answers it.
      run(() => {}),
      // Tempo ID answers with a status, whose body never ends.
      run((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.write('{')
      }),
    ])

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/authorize",
        "POST /v1/authorize",
      ]
    `)
    expect(silent).toMatchInlineSnapshot(`
      {
        "error": {
          "code": "server_error",
          "message": "The authorization received no response. Check the connection, then authorize again.",
          "status": 0,
        },
        "timely": true,
      }
    `)
    expect(stalled).toMatchInlineSnapshot(`
      {
        "error": {
          "code": "server_error",
          "message": "The response ended before its body arrived. Check the connection, then retry the request.",
          "status": 0,
        },
        "timely": true,
      }
    `)
  }, 35_000)
})

/** Starts a server on a free port of `127.0.0.1` until the test ends, and returns its origin. */
async function listen(handler: Http.RequestListener) {
  const server = Http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/**
 * Runs the module of `lines` in Workers at the compatibility date 2025-01-01 until the test ends.
 * Imports resolve from this folder.
 */
async function worker(lines: readonly string[]) {
  const output = await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    stdin: {
      contents: lines.join('\n'),
      loader: 'ts',
      resolveDir: import.meta.dirname,
    },
    write: false,
  })
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2025-01-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      script: output.outputFiles[0]!.text,
    }),
  )
  onTestFinished(() => miniflare.dispose())
  return miniflare
}
