/**
 * Tests `Actions.fetch` and `Actions.authorize` without a server: the URL that a request outside a
 * page names, the DPoP token that no key of the instance binds, and the refusal of an access key.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Base64 } from 'ox'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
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
})

describe('authorize with organization', () => {
  /** The organization that each authorization names. */
  const organization = 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB'

  /** Returns an instance whose authorization issues an ID token with `claims`, and records each request. */
  const instance = (claims: Record<string, unknown>) => {
    const requests: string[] = []
    const auth = Accounts.from({
      account: false,
      clientId: 'client_test',
      fetch: (input) =>
        Promise.resolve(
          (() => {
            const { pathname } = new URL(String(input))
            requests.push(pathname)
            if (pathname === '/oauth2/revoke') return new Response(null)
            return Response.json({
              tokens: {
                access_token: 'access-token',
                expires_in: 3600,
                id_token: `e30.${Base64.fromString(
                  JSON.stringify({
                    email: 'user@example.com',
                    sub: 'user_1',
                    ...claims,
                  }),
                  { pad: false, url: true },
                )}.signature`,
                refresh_token: 'refresh-token',
              },
              type: 'tokens',
            })
          })(),
        ),
      redirectUri: 'https://app.example.com/callback',
      url: 'https://id.example.com',
    })
    return { auth, requests }
  }

  test('refuses tokens of no organization, such as from a Tempo ID that ignores organization, and revokes their refresh token', async () => {
    const { auth, requests } = instance({})

    const error = await Actions.authorize(auth, {
      check: false,
      organization,
    }).catch((error: unknown) => error)

    expect(
      error instanceof Accounts.RequestError && {
        code: error.code,
        meta: error.meta,
        reason: error.reason,
        requests,
        status: error.status,
      },
    ).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "meta": {
          "organization": "org_4Fq2zX8mN1pR7tY0wK3hJ6vB",
        },
        "reason": "organization_membership_required",
        "requests": [
          "/v1/authorize",
          "/oauth2/revoke",
        ],
        "status": 403,
      }
    `)
  })

  test("returns the user's organization for tokens of the named organization", async () => {
    const { auth } = instance({ org_id: organization, org_role: 'owner' })

    const result = await Actions.authorize(auth, { check: false, organization })

    expect(result?.user.organization).toMatchInlineSnapshot(`
      {
        "id": "org_4Fq2zX8mN1pR7tY0wK3hJ6vB",
        "role": "owner",
      }
    `)
  })
})
