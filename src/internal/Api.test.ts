/**
 * Tests the headers of a request that sends an access token, as `Actions.fetch` and `backend.fetch`
 * build them, the requests to Tempo ID that carry a secret, and the read of a challenge signature
 * from Tempo ID's response, and the refusal of a token response without an access token or a
 * lifetime, or of a key authorization that does not parse, or of an account that is no address, and
 * the refusal of an access token by an API response.
 * @module
 */
import { decodeJwt } from 'jose'
import { Address, Base64, Hex, Secp256k1, Signature } from 'ox'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import type { RequestError } from '../Accounts.js'
import * as Api from './Api.js'
import * as Dpop from './Dpop.js'

const base64url = { pad: false, url: true } as const

describe('requestHeaders', () => {
  test('drops a DPoP header of init beside a Bearer token', () => {
    const headers = Api.requestHeaders(
      { dpop: 'proof-of-the-browser' },
      { tokenHeaders: { authorization: 'Bearer access-token' } },
    )

    expect(Object.fromEntries(headers)).toMatchInlineSnapshot(`
      {
        "authorization": "Bearer access-token",
      }
    `)
  })

  test("replaces a DPoP header of init with the token's proof", () => {
    const headers = Api.requestHeaders(
      { authorization: 'Basic other', dpop: 'proof-of-the-browser' },
      { tokenHeaders: { authorization: 'DPoP access-token', dpop: 'proof' } },
    )

    expect(Object.fromEntries(headers)).toMatchInlineSnapshot(`
      {
        "authorization": "DPoP access-token",
        "dpop": "proof",
      }
    `)
  })

  test('keeps the other headers of init', () => {
    const headers = Api.requestHeaders(
      { 'content-type': 'application/json' },
      { tokenHeaders: { authorization: 'Bearer access-token' } },
    )

    expect(Object.fromEntries(headers)).toMatchInlineSnapshot(`
      {
        "authorization": "Bearer access-token",
        "content-type": "application/json",
      }
    `)
  })
})

describe('authorization', () => {
  test('throws server_error with status 200 for a key authorization that does not parse, and quotes none of it', () => {
    // A signature type that no parser here knows, such as a newer one.
    const body = {
      account: '0x000000000000000000000000000000000000dEaD',
      key_authorization: {
        chainId: '0xa5bf',
        expiry: null,
        keyId: '0x000000000000000000000000000000000000bEEF',
        keyType: 'secp256k1',
        signature: { type: 'future' },
      },
      tokens: {
        access_token: 'access-token',
        expires_in: 3600,
        refresh_token: 'refresh-token',
      },
    } as unknown as Parameters<typeof Api.authorization>[0]

    const error = (() => {
      try {
        return Api.authorization(body, { material: {} })
      } catch (error) {
        return error
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: Invalid key authorization: the response holds a key authorization that does not parse, such as of a newer signature type. Update the package, then sign in again.]`,
    )
    expect({
      cause: (error as Error).cause,
      code: (error as RequestError).code,
      status: (error as RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "status": 200,
      }
    `)
  })
  test('throws server_error with status 200 for an account that is no address, and quotes none of it', () => {
    const privateKey = Secp256k1.randomPrivateKey()
    const signature = Signature.toRpc(
      Secp256k1.sign({ payload: Hex.random(32), privateKey }),
    )
    const body = {
      account: '0xnot-an-address',
      key_authorization: {
        chainId: '0x539',
        expiry: null,
        keyId: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
        keyType: 'secp256k1',
        signature: { type: 'secp256k1', ...signature },
      },
      tokens: {
        access_token: 'access-token',
        expires_in: 3600,
        refresh_token: 'refresh-token',
      },
    } as unknown as Parameters<typeof Api.authorization>[0]

    const error = (() => {
      try {
        return Api.authorization(body, { material: { privateKey } })
      } catch (error) {
        return error
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: Invalid account: the response to a request with an access key holds an account that is no address. Sign in again.]`,
    )
    expect({
      cause: (error as Error).cause,
      code: (error as RequestError).code,
      status: (error as RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "status": 200,
      }
    `)
  })
})

describe('challengeSignature', () => {
  test("reads the account's signature of the challenge, with the account as address, and nothing from a response without one", () => {
    const account = '0x7a3f9c2b1e5d8a4f6c0b3e7d9a2f5c8b1e4d7a0f'

    const read = Api.challengeSignature({
      account,
      challenge_signature: '0x1234',
    })
    const none = Api.challengeSignature({ account })

    expect(read).toMatchInlineSnapshot(`
      {
        "address": "0x7a3f9c2b1e5d8a4f6c0b3e7d9a2f5c8b1e4d7a0f",
        "challengeSignature": "0x1234",
      }
    `)
    expect(none).toMatchInlineSnapshot(`{}`)
  })
})

describe('json', () => {
  test('throws server_error for a success response without JSON, and quotes none of the body', async () => {
    const response = new Response('<!doctype html><title>Gateway</title>', {
      headers: { 'content-type': 'text/html' },
      status: 200,
    })

    const error = await Api.json(response).then(
      (body) => ({ resolved: body }),
      (error: RequestError) => ({
        cause: error.cause,
        code: error.code,
        message: error.message,
        name: error.name,
        status: error.status,
      }),
    )

    expect(error).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "message": "Invalid response: the success response holds no JSON. Check the instance's \`url\`, then retry the request.",
        "name": "Accounts.RequestError",
        "status": 200,
      }
    `)
  })

  test('throws server_error with status 0 for a success response whose body does not arrive', async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError('network error'))
        },
      }),
      { status: 200 },
    )

    const error = await Api.json(response).then(
      (body) => ({ resolved: body }),
      (error: RequestError) => ({
        cause: error.cause,
        code: error.code,
        message: error.message,
        status: error.status,
      }),
    )

    expect(error).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "message": "The response ended before its body arrived. Check the connection, then retry the request.",
        "status": 0,
      }
    `)
  })

  test('throws redirect_refused for a redirect in place of a response, which a request with a credential does not follow', async () => {
    const response = new Response(null, {
      headers: { location: 'https://other.example/oauth2/token' },
      status: 307,
    })

    const error = await Api.json(response).catch(
      (error: Accounts.RequestError) => error,
    )

    expect({
      code: (error as Accounts.RequestError).code,
      message: (error as Accounts.RequestError).message,
      status: (error as Accounts.RequestError).status,
    }).toMatchInlineSnapshot(`
      {
        "code": "redirect_refused",
        "message": "Refused redirect: the request goes only to the issuer's origin. Set \`url\` to the issuer's origin.",
        "status": 0,
      }
    `)
  })

  test('throws redirect_refused for a redirect whose body errors before the cancel', async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError('network error'))
        },
      }),
      {
        headers: { location: 'https://other.example/oauth2/token' },
        status: 307,
      },
    )

    const error = await Api.json(response).catch((error: unknown) => error)

    expect([(error as RequestError).name, (error as RequestError).code])
      .toMatchInlineSnapshot(`
      [
        "Accounts.RequestError",
        "redirect_refused",
      ]
    `)
  })

  test('tells a refused redirect from a server error whose body names its code', async () => {
    const [redirect, forged] = await Promise.all([
      Api.json(new Response(null, { status: 307 })).catch(
        (error: unknown) => error,
      ),
      Api.json(
        Response.json({ error: 'redirect_refused' }, { status: 500 }),
      ).catch((error: unknown) => error),
    ])

    expect([Api.redirectRefused(redirect), Api.redirectRefused(forged)])
      .toMatchInlineSnapshot(`
      [
        true,
        false,
      ]
    `)
  })

  test('throws the refusal of an error response without JSON', async () => {
    const response = new Response('Forbidden', { status: 403 })

    const error = await Api.json(response).catch((error: RequestError) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: Request failed with status 403.]`,
    )
  })
})

describe('sameHost', () => {
  const rows = [
    ['https://id.tempo.xyz', 'https://id.tempo.xyz/connections', true],
    ['https://id.tempo.xyz', 'https://app.tempo.xyz/', false],
    ['https://id.tempo.xyz', 'https://app.example.com/', false],
    ['https://id.tempo.xyz', 'http://id.tempo.xyz/', false],
    ['https://id-preview.vercel.app', 'https://myapp.vercel.app/', false],
    ['http://localhost:5173', 'http://localhost:3000/', true],
  ] as const
  for (const [url, page, expected] of rows)
    test(`returns ${expected} for a page at ${page} beside Tempo ID at ${url}`, () => {
      expect(Api.sameHost({ url }, { page })).toBe(expected)
    })
})

describe('jkt', () => {
  test('returns undefined within 50 milliseconds for a payload outside base64url, such as a long run of padding', () => {
    // The payload's padding strip takes seconds on such a segment without the check.
    const token = `a.${'='.repeat(65_536)}x.signature`

    const start = performance.now()
    const result = Api.jkt(token)
    const elapsed = performance.now() - start

    expect({ fast: elapsed < 50, result }).toMatchInlineSnapshot(`
      {
        "fast": true,
        "result": undefined,
      }
    `)
  })
})

describe('grant', () => {
  const token = (claims: unknown) =>
    [
      'header',
      Base64.fromString(JSON.stringify(claims), { pad: false, url: true }),
      'signature',
    ].join('.')
  // The instance reaches Tempo ID at another URL than its public origin, the tokens' `iss`.
  const auth = {
    scope: 'openid email offline_access',
    url: 'http://tempo-id.internal:8787',
  }

  test("returns the scopes and the audiences outside Tempo ID of a token with an API's own scopes", () => {
    expect(
      Api.grant(
        auth,
        token({
          aud: [
            'https://api.tempo.xyz',
            'https://id.tempo.xyz/oauth2/userinfo',
          ],
          iss: 'https://id.tempo.xyz',
          scope: 'openid email offline_access data:read',
        }),
      ),
    ).toMatchInlineSnapshot(`
      {
        "resource": [
          "https://api.tempo.xyz",
        ],
        "scope": "openid email offline_access data:read",
      }
    `)
  })

  test("returns the audiences outside Tempo ID of a token with only the instance's scopes, without its scopes", () => {
    expect(
      Api.grant(
        auth,
        token({
          aud: [
            'https://mcp.example.com/mcp',
            'https://id.tempo.xyz/oauth2/userinfo',
          ],
          iss: 'https://id.tempo.xyz',
          scope: 'openid email offline_access',
        }),
      ),
    ).toMatchInlineSnapshot(`
      {
        "resource": [
          "https://mcp.example.com/mcp",
        ],
      }
    `)
  })

  test("returns nothing for a token with only the instance's scopes, or one that does not decode", () => {
    expect([
      Api.grant(
        auth,
        token({
          aud: 'https://id.tempo.xyz',
          iss: 'https://id.tempo.xyz',
          scope: 'openid email',
        }),
      ),
      Api.grant(auth, 'not-a-token'),
    ]).toMatchInlineSnapshot(`
      [
        {},
        {},
      ]
    `)
  })
})

describe('refusesToken', () => {
  test('refuses for a 401 whose challenge names invalid_token', async () => {
    const response = Response.json(
      { error: 'invalid_token' },
      {
        headers: { 'www-authenticate': 'DPoP error="invalid_token"' },
        status: 401,
      },
    )

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`true`)
  })

  test('refuses for a 401 without a challenge whose JSON body names invalid_token, and keeps the body', async () => {
    const response = Response.json({ error: 'invalid_token' }, { status: 401 })

    const refused = await Api.refusesToken(response)

    expect({ body: await response.json(), refused }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "invalid_token",
        },
        "refused": true,
      }
    `)
  })

  test('refuses for a 401 whose challenge holds no error and whose JSON body names invalid_token', async () => {
    const response = Response.json(
      { error: 'invalid_token' },
      {
        headers: {
          'www-authenticate':
            'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"',
        },
        status: 401,
      },
    )

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`true`)
  })

  test('keeps a readable challenge that names another error over the body', async () => {
    const response = Response.json(
      { error: 'invalid_token' },
      {
        headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
        status: 401,
      },
    )

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`false`)
  })

  test('does not refuse for a 401 without JSON, or another status with the body', async () => {
    const results = await Promise.all([
      Api.refusesToken(new Response('invalid_token', { status: 401 })),
      Api.refusesToken(
        Response.json({ error: 'invalid_request' }, { status: 401 }),
      ),
      Api.refusesToken(
        Response.json({ error: 'invalid_token' }, { status: 403 }),
      ),
    ])

    expect(results).toMatchInlineSnapshot(`
      [
        false,
        false,
        false,
      ]
    `)
  })
})

describe('expired', () => {
  const token = (claims: unknown) =>
    [
      'header',
      Base64.fromString(JSON.stringify(claims), { pad: false, url: true }),
      'signature',
    ].join('.')
  const now = () => Math.floor(Date.now() / 1_000)

  test.each([
    {
      expected: true,
      name: 'an exp that passed over a minute ago',
      token: () => token({ exp: now() - 61 }),
    },
    {
      expected: false,
      name: 'an exp that passed within a minute',
      token: () => token({ exp: now() - 30 }),
    },
    {
      expected: false,
      name: 'an exp to come',
      token: () => token({ exp: now() + 60 }),
    },
    { expected: false, name: 'no exp', token: () => token({ sub: 'user_1' }) },
    {
      expected: false,
      name: 'an exp that is no number',
      token: () => token({ exp: '1' }),
    },
    {
      expected: false,
      name: 'claims that do not parse',
      token: () => 'header.%%%.signature',
    },
    { expected: false, name: 'no claims', token: () => 'opaque' },
  ])('returns $expected for $name', (row) => {
    expect(Api.expired(row.token())).toBe(row.expected)
  })
})

describe('user', () => {
  test('throws server_error for an ID token whose claims do not parse, and quotes none of the token', () => {
    const payload = Base64.fromString('sub=user_1&email=user@example.com', {
      pad: false,
      url: true,
    })
    const tokens = {
      accessToken: 'access-token',
      expiresAt: 0,
      idToken: `header.${payload}.signature`,
      refreshToken: 'refresh-token',
    }

    const error = (() => {
      try {
        return { resolved: Api.user(tokens) }
      } catch (error) {
        const { cause, code, message, name, status } = error as RequestError
        return { cause, code, message, name, status }
      }
    })()

    expect(error).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "message": "Invalid ID token: the response holds no ID token whose claims parse. Sign in again.",
        "name": "Accounts.RequestError",
        "status": 200,
      }
    `)
  })
  test('reads the organization of an ID token from org_id and org_role, and none without them', () => {
    const idToken = (claims: Record<string, unknown>) =>
      `header.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.signature`
    const tokens = (claims: Record<string, unknown>) => ({
      accessToken: 'access-token',
      expiresAt: 0,
      idToken: idToken({ email: 'user@example.com', sub: 'user_1', ...claims }),
      refreshToken: 'refresh-token',
    })

    const users = [
      Api.user(
        tokens({ org_id: 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB', org_role: 'member' }),
      ),
      Api.user(tokens({})),
    ]

    expect(users).toMatchInlineSnapshot(`
      [
        {
          "email": "user@example.com",
          "id": "user_1",
          "organization": {
            "id": "org_4Fq2zX8mN1pR7tY0wK3hJ6vB",
            "role": "member",
          },
        },
        {
          "email": "user@example.com",
          "id": "user_1",
        },
      ]
    `)
  })

  test('refreshed keeps the user, and takes the role in the same organization from a refreshed ID token', () => {
    const idToken = (claims: Record<string, unknown>) =>
      `header.${Base64.fromString(JSON.stringify({ email: 'user@example.com', sub: 'user_1', ...claims }), { pad: false, url: true })}.signature`
    const tokens = (idToken?: string) => ({
      accessToken: 'access-token',
      expiresAt: 0,
      ...(idToken ? { idToken } : {}),
      refreshToken: 'refresh-token',
    })
    const id = 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB'
    const current = {
      email: 'user@example.com',
      id: 'user_1',
      organization: { id, role: 'member' },
    } as const

    const results = {
      changed: Api.refreshed(
        current,
        tokens(idToken({ org_id: id, org_role: 'admin' })),
      ),
      noIdToken: Api.refreshed(current, tokens()) === current,
      none: Api.refreshed(current, tokens(idToken({}))) === current,
      other:
        Api.refreshed(
          current,
          tokens(
            idToken({
              org_id: 'org_0000000000000000000000ab',
              org_role: 'owner',
            }),
          ),
        ) === current,
      otherUser:
        Api.refreshed(
          current,
          tokens(idToken({ org_id: id, org_role: 'admin', sub: 'user_2' })),
        ) === current,
      unparsed:
        Api.refreshed(current, tokens('header.@.signature')) === current,
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "changed": {
          "email": "user@example.com",
          "id": "user_1",
          "organization": {
            "id": "org_4Fq2zX8mN1pR7tY0wK3hJ6vB",
            "role": "admin",
          },
        },
        "noIdToken": true,
        "none": true,
        "other": true,
        "otherUser": true,
        "unparsed": true,
      }
    `)
  })

  test('throws server_error for an ID token whose claims parse to no user', () => {
    const tokens = {
      accessToken: 'access-token',
      expiresAt: 0,
      idToken: `header.${Base64.fromString('null', { pad: false, url: true })}.signature`,
      refreshToken: 'refresh-token',
    }

    const error = (() => {
      try {
        return { resolved: Api.user(tokens) }
      } catch (error) {
        const { cause, code, message, name, status } = error as RequestError
        return { cause, code, message, name, status }
      }
    })()

    expect(error).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "message": "Invalid ID token: the response holds no ID token whose claims parse. Sign in again.",
        "name": "Accounts.RequestError",
        "status": 200,
      }
    `)
  })
})

describe('tokens', () => {
  test('counts expires_in from sentAt, the start of the request that issued the tokens', () => {
    const sentAt = Date.now() - 1_000

    const tokens = Api.tokens(
      { access_token: 'access-token', expires_in: 300 },
      { sentAt },
    )

    expect(tokens.expiresAt - sentAt).toMatchInlineSnapshot(`300000`)
  })

  test('throws server_error with status 200 for a response without an access token or a finite lifetime, and quotes none of it', () => {
    const responses = [
      { expires_in: 300, refresh_token: 'refresh-token' },
      { access_token: '', expires_in: 300, refresh_token: 'refresh-token' },
      { access_token: 'access-token', refresh_token: 'refresh-token' },
      {
        access_token: 'access-token',
        expires_in: '300',
        refresh_token: 'refresh-token',
      },
    ] as unknown as readonly Api.TokenResponse[]

    const errors = responses.map((response) => {
      try {
        return Api.tokens(response)
      } catch (error) {
        const { cause, code, message, status } = error as RequestError
        return { cause, code, message, status }
      }
    })

    expect(errors).toMatchInlineSnapshot(`
      [
        {
          "cause": undefined,
          "code": "server_error",
          "message": "Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.",
          "status": 200,
        },
        {
          "cause": undefined,
          "code": "server_error",
          "message": "Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.",
          "status": 200,
        },
        {
          "cause": undefined,
          "code": "server_error",
          "message": "Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.",
          "status": 200,
        },
        {
          "cause": undefined,
          "code": "server_error",
          "message": "Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.",
          "status": 200,
        },
      ]
    `)
  })
})

describe('tokenHeaders', () => {
  test("signs a proof with the device's current `iat` for an app's API, and one 60 seconds earlier for Tempo ID", async () => {
    const dpop = await Dpop.create()
    const auth = Accounts.from({
      clientId: 'https://app.example.com',
      dpop,
      url: 'https://id.example.com',
    })
    const accessToken = [
      Base64.fromString(JSON.stringify({ alg: 'RS256' }), base64url),
      Base64.fromString(
        JSON.stringify({ cnf: { jkt: Dpop.thumbprint(dpop) } }),
        base64url,
      ),
      'signature',
    ].join('.')
    const now = Math.floor(Date.now() / 1000)

    const ages = await Promise.all(
      [
        'https://api.example.com/me',
        'https://id.example.com/oauth2/userinfo',
      ].map(async (url) => {
        const headers = await Api.tokenHeaders(auth, {
          accessToken,
          method: 'GET',
          url,
        })
        const { iat } = decodeJwt(headers.dpop!)
        // A second can pass between the reads. Adding 0 turns the -0 of such a read into 0.
        return Math.round((now - iat!) / 10) * 10 + 0
      }),
    )

    expect(ages).toMatchInlineSnapshot(`
      [
        0,
        60,
      ]
    `)
  })
})
