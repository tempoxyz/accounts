/**
 * Tests the headers of a request that sends an access token, as `Actions.fetch` and `backend.fetch`
 * build them, the requests to Tempo ID that carry a secret, and the read of a challenge signature
 * from Tempo ID's response, and the refusal of a token response without an access token or a
 * lifetime, or of a key authorization that does not parse, or of an account that is no address, and
 * the refusal of an access token by an API response, and the media type of each form request.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Vm from 'node:vm'
import { decodeJwt, exportJWK, generateKeyPair } from 'jose'
import { Address, Base64, Hex, Secp256k1, Signature } from 'ox'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import { createActor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Polyfill from 'whatwg-fetch'
import * as Accounts from '../Accounts.js'
import type { RequestError } from '../Accounts.js'
import * as DeviceActions from '../actions/device.js'
import * as OauthActions from '../actions/oauth.js'
import * as Api from './Api.js'
import { machines } from './Api.js'
import * as ApiAccount from './ApiAccount.js'
import * as ClientAssertion from './ClientAssertion.js'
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
    } as unknown as Parameters<typeof ApiAccount.authorization>[0]

    const error = (() => {
      try {
        return ApiAccount.authorization(body, { material: {} })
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
    } as unknown as Parameters<typeof ApiAccount.authorization>[0]

    const error = (() => {
      try {
        return ApiAccount.authorization(body, { material: { privateKey } })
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

  test('throws server_error with status 200 for a response without tokens', () => {
    const privateKey = Secp256k1.randomPrivateKey()
    const signature = Signature.toRpc(
      Secp256k1.sign({ payload: Hex.random(32), privateKey }),
    )
    const body = {
      account: '0x000000000000000000000000000000000000dEaD',
      key_authorization: {
        chainId: '0x539',
        expiry: null,
        keyId: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
        keyType: 'secp256k1',
        signature: { type: 'secp256k1', ...signature },
      },
    } as unknown as Parameters<typeof ApiAccount.authorization>[0]

    const error = (() => {
      try {
        return ApiAccount.authorization(body, { material: { privateKey } })
      } catch (error) {
        return error
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.]`,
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

describe('withoutAccessKey', () => {
  test('throws server_error for a non-string ID token in a headless response', () => {
    const body = {
      tokens: {
        access_token: 'access-token',
        expires_in: 300,
        id_token: {},
        refresh_token: 'refresh-token',
      },
    } as unknown as Parameters<typeof Api.withoutAccessKey>[0]

    const error = (() => {
      try {
        return Api.withoutAccessKey(body, {
          clientId: 'app',
          issuer: 'https://id.example.com',
        })
      } catch (error) {
        const { code, name, status } = error as RequestError
        return { code, name, status }
      }
    })()

    expect(error).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "name": "Accounts.RequestError",
        "status": 200,
      }
    `)
  })

  test('throws server_error with status 200 for a response without tokens', () => {
    const body = {} as unknown as Parameters<typeof Api.withoutAccessKey>[0]

    const error = (() => {
      try {
        return Api.withoutAccessKey(body)
      } catch (error) {
        return error
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.]`,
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

describe('answered', () => {
  test('refuses a redirect without waiting for its body and bounds requests even when fetch drops the signal', async () => {
    const closed: string[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.url === '/stall') return
      if (request.url === '/redirect')
        response.writeHead(302, { location: '/stall' })
      if (request.url === '/body')
        response.on('close', () => closed.push('body'))
      response.write('{')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const auth = Accounts.from({
      clientId: 'client_1',
      fetch: (input, init) => fetch(input, { ...init, signal: null }),
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    })
    const timed = Api.answered(auth, { message: 'No response.', timeout: 1000 })

    try {
      const errors = await Promise.all(
        ['/redirect', '/stall', '/body'].map((path) =>
          Api.post(timed, path, { json: {} })
            .then(Api.json)
            .catch((error: RequestError) => [error.code, error.status]),
        ),
      )

      // Check the connection before teardown, which closes every request.
      await expect.poll(() => closed, { timeout: 2000 }).toContain('body')
      expect(errors).toMatchInlineSnapshot(`
        [
          [
            "redirect_refused",
            0,
          ],
          [
            "server_error",
            0,
          ],
          [
            "server_error",
            0,
          ],
        ]
      `)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test('returns a response whose body is a Node stream, and bounds the wait for it', async () => {
    const body = { text: 'a'.repeat(100_000) }
    const server = Http.createServer((request, response) => {
      request.resume()
      response.writeHead(200, { 'tempo-id-signed-in': 'true' })
      if (request.url === '/stall') response.write('{')
      else response.end(JSON.stringify(body))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    // Returns the shape of a fetch on Node streams, whose body has no `getReader`.
    const nodeFetch = async (input: string | URL | Request) => {
      const message = await new Promise<Http.IncomingMessage>((resolve) =>
        Http.get(String(input), resolve),
      )
      let used = false
      return {
        body: message,
        headers: new Headers(message.headers as Record<string, string>),
        ok: true,
        status: message.statusCode,
        async text() {
          if (used) throw new TypeError('body used already')
          used = true
          let text = ''
          for await (const chunk of message) text += chunk
          return text
        },
        type: 'default',
      } as unknown as Response
    }
    const auth = Accounts.from({
      clientId: 'client_1',
      fetch: nodeFetch,
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    })
    const timed = Api.answered(auth, { message: 'No response.', timeout: 1000 })

    try {
      const answered = await Api.post(timed, '/', { json: {} })
      expect(answered.headers.get('Tempo-Id-Signed-In')).toMatchInlineSnapshot(
        `"true"`,
      )
      expect(
        (await Api.json<typeof body>(answered)).text.length,
      ).toMatchInlineSnapshot(`100000`)

      const stalled = await Api.post(timed, '/stall', { json: {} })
      expect(stalled.headers.get('Tempo-Id-Signed-In')).toMatchInlineSnapshot(
        `"true"`,
      )
      const error = await Api.json(stalled).catch((error: unknown) => error)
      if (!(error instanceof Accounts.RequestError)) throw error
      expect([error.code, error.status]).toMatchInlineSnapshot(`
        [
          "server_error",
          0,
        ]
      `)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test('keeps the status and the headers of a refusal whose body does not arrive, for a web stream and a Node stream', async () => {
    const server = Http.createServer((request, response) => {
      request.resume()
      response.writeHead(429, { 'tempo-id-signed-in': 'true' })
      response.write('{', () => {
        if (request.url === '/drop') response.socket?.destroy()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // Returns the shape of a fetch on Node streams, whose body has no `getReader`.
    const nodeFetch = async (input: string | URL | Request) => {
      const response = await fetch(input)
      return {
        body: {},
        headers: response.headers,
        ok: response.ok,
        status: response.status,
        text: () => response.text(),
        type: 'default',
      } as unknown as Response
    }
    const read = async (fetch: typeof globalThis.fetch, path: string) => {
      const auth = Accounts.from({ clientId: 'client_1', fetch, url })
      const timed = Api.answered(auth, {
        message: 'No response.',
        timeout: 500,
      })
      const response = await Api.post(timed, path, { json: {} })
      const error = await Api.json(response).catch((error: unknown) => error)
      if (!(error instanceof Accounts.RequestError)) throw error
      return [error.status, response.headers.get('Tempo-Id-Signed-In')]
    }

    try {
      expect({
        node: await read(nodeFetch, '/drop'),
        nodeStalled: await read(nodeFetch, '/stall'),
        web: await read(fetch, '/drop'),
        webStalled: await read(fetch, '/stall'),
      }).toMatchInlineSnapshot(`
        {
          "node": [
            429,
            "true",
          ],
          "nodeStalled": [
            429,
            "true",
          ],
          "web": [
            429,
            "true",
          ],
          "webStalled": [
            429,
            "true",
          ],
        }
      `)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test('ends the body of a response that arrives as the timeout aborts the request', async () => {
    let canceled = 0
    const auth = Accounts.from({
      clientId: 'client_1',
      fetch: (_, init) =>
        new Promise((resolve) => {
          init!.signal!.addEventListener('abort', () =>
            resolve(
              new Response(
                new ReadableStream({
                  cancel() {
                    canceled++
                  },
                }),
              ),
            ),
          )
        }),
      url: 'http://127.0.0.1:1',
    })
    const timed = Api.answered(auth, { message: 'No response.', timeout: 50 })

    const error = await Api.post(timed, '/', { json: {} })
      .then(Api.json)
      .catch((error: unknown) => error)

    if (!(error instanceof Accounts.RequestError)) throw error
    expect([error.code, error.status]).toMatchInlineSnapshot(`
      [
        "server_error",
        0,
      ]
    `)
    expect(canceled).toMatchInlineSnapshot(`1`)
  })
})

describe('formHeaders', () => {
  test('names the media type of each form request and isolates in-place header edits', async () => {
    const leaks: string[] = []
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      requests.push(
        [request.url, request.headers['content-type'] ?? 'none'].join(' '),
      )
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          access_token: 'access-token',
          active: false,
          device_code: 'device-code',
          expires_in: 60,
          request_uri: 'urn:ietf:params:oauth:request_uri:1',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://id.tempo.xyz/device',
          verification_uri_complete:
            'https://id.tempo.xyz/device?code=ABCD-EFGH',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.close()
    })
    const auth = Accounts.from({
      clientId: 'client_1',
      // The fetch of Expo encodes the form to bytes, and OkHttp sends only the headers of the call.
      fetch: (input, init) => {
        if (new Headers(init?.headers).has('x-trace')) leaks.push(String(input))
        if (init?.headers) Object.assign(init.headers, { 'x-trace': 'trace' })
        return fetch(input, {
          ...init,
          body: new TextEncoder().encode(String(init?.body)),
        })
      },
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    })

    await Api.par(auth, () => new URLSearchParams({ response_type: 'code' }))
    await Api.token(auth, { code: 'code', grant_type: 'authorization_code' })
    await Api.refresh(auth, { refreshToken: 'refresh-token' })
    await Api.revoke(auth, { refreshToken: 'refresh-token' })
    await DeviceActions.authorize(auth, { accessKey: undefined })
    await DeviceActions.fund(auth, {
      chainId: 1337,
      funding: { amount: '1', currency: 'USD' },
      guest: 'guest',
    })
    await OauthActions.introspect(auth, { token: 'access-token' })

    expect(leaks).toMatchInlineSnapshot(`[]`)
    expect(requests).toMatchInlineSnapshot(`
      [
        "/oauth2/par application/x-www-form-urlencoded;charset=UTF-8",
        "/oauth2/token application/x-www-form-urlencoded;charset=UTF-8",
        "/oauth2/token application/x-www-form-urlencoded;charset=UTF-8",
        "/oauth2/revoke application/x-www-form-urlencoded;charset=UTF-8",
        "/device/code application/x-www-form-urlencoded;charset=UTF-8",
        "/device/code application/x-www-form-urlencoded;charset=UTF-8",
        "/oauth2/introspect application/x-www-form-urlencoded;charset=UTF-8",
      ]
    `)
  })
})

describe('json', () => {
  test('refuses a copied redirect response while its body has not ended', async () => {
    // The other branch stays unread, so the cancel of this one never settles.
    const response = new Response(new ReadableStream(), { status: 302 })
    response.clone()

    const error = await Api.json(response).catch((error: unknown) => error)

    if (!(error instanceof Accounts.RequestError)) throw error
    expect(error.code).toMatchInlineSnapshot(`"redirect_refused"`)
  })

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

  test("names the reason and the organization of the token endpoint's refusal for an organization, and keeps any other refusal as it is", async () => {
    const organization = 'org_7Hq2LmN9pR4sT6vW8xY0zA1b'
    const required = `SSO required: ${organization} requires sign-in through its SSO provider. Sign in through the organization SSO provider.`
    const bodies = [
      {
        error: 'invalid_grant',
        error_description: `Organization app access required: ${organization} holds no access to app_1. Ask a Tempo ID admin to grant the organization access.`,
      },
      { error: 'invalid_grant', error_description: required },
      { error: 'invalid_grant', error_description: 'invalid refresh token' },
      { error: 'invalid_grant' },
      { error: 'invalid_request', error_description: required },
      {
        error: 'invalid_grant',
        error_description: required,
        reason: 'invalid_code',
      },
    ]

    const errors = await Promise.all(
      bodies.map((body) => {
        const auth = Accounts.from({
          clientId: 'client_1',
          fetch: () => Promise.resolve(Response.json(body, { status: 400 })),
        })
        return Api.refresh(auth, { refreshToken: 'refresh-token' }).catch(
          (error: unknown) => error,
        ) as Promise<RequestError>
      }),
    )

    expect(
      errors.map((error) => [
        error.reason,
        error.field,
        error.meta?.organization,
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "organization_app_access_required",
          "organization",
          "org_7Hq2LmN9pR4sT6vW8xY0zA1b",
        ],
        [
          "sso_required",
          "organization",
          "org_7Hq2LmN9pR4sT6vW8xY0zA1b",
        ],
        [
          undefined,
          undefined,
          undefined,
        ],
        [
          undefined,
          undefined,
          undefined,
        ],
        [
          undefined,
          undefined,
          undefined,
        ],
        [
          "invalid_code",
          undefined,
          undefined,
        ],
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

  test('throws server_error, and names the status, for a gateway error whose body holds no OAuth error code', async () => {
    const errors = await Promise.all(
      [
        { error: { code: '502', message: 'Bad gateway' } },
        { error: 502, error_description: { text: 'Bad gateway' } },
        { message: 'Bad gateway' },
      ].map((body) =>
        Api.json(Response.json(body, { status: 502 })).catch(
          ({ code, message, status }: RequestError) => ({
            code,
            message,
            status,
          }),
        ),
      ),
    )

    expect(errors).toMatchInlineSnapshot(`
      [
        {
          "code": "server_error",
          "message": "Request failed with status 502.",
          "status": 502,
        },
        {
          "code": "server_error",
          "message": "Request failed with status 502.",
          "status": 502,
        },
        {
          "code": "server_error",
          "message": "Request failed with status 502.",
          "status": 502,
        },
      ]
    `)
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

describe('audience', () => {
  const token = (claims: unknown) =>
    [
      'header',
      Base64.fromString(JSON.stringify(claims), { pad: false, url: true }),
      'signature',
    ].join('.')

  test('returns sorted unique string aud entries, or undefined without them', () => {
    expect([
      Api.audience(token({ aud: 'https://mcp-a.example/mcp' })),
      Api.audience(
        token({
          aud: [
            'https://id.tempo.xyz/oauth2/userinfo',
            'https://mcp-a.example/mcp',
            'https://mcp-a.example/mcp',
          ],
        }),
      ),
      Api.audience(token({ sub: 'user_1' })),
      Api.audience('not-a-token'),
    ]).toMatchInlineSnapshot(`
      [
        [
          "https://mcp-a.example/mcp",
        ],
        [
          "https://id.tempo.xyz/oauth2/userinfo",
          "https://mcp-a.example/mcp",
        ],
        undefined,
        undefined,
      ]
    `)
  })

  test('compares two tokens by their normalized aud claim', () => {
    const a1 = token({
      aud: [
        'https://mcp-a.example/mcp',
        'https://id.tempo.xyz/oauth2/userinfo',
      ],
    })
    const a2 = token({
      aud: [
        'https://id.tempo.xyz/oauth2/userinfo',
        'https://mcp-a.example/mcp',
      ],
    })
    const b = token({
      aud: [
        'https://mcp-b.example/mcp',
        'https://id.tempo.xyz/oauth2/userinfo',
      ],
    })
    const broadened = token({
      aud: [
        'https://mcp-a.example/mcp',
        'https://mcp-b.example/mcp',
        'https://id.tempo.xyz/oauth2/userinfo',
      ],
    })
    const single = token({ aud: 'https://mcp-a.example/mcp' })
    const array = token({ aud: ['https://mcp-a.example/mcp'] })

    expect({
      broadened: Api.sameAudience(a1, { other: broadened }),
      different: Api.sameAudience(a1, { other: b }),
      opaqueAndJwt: Api.sameAudience('access-token', { other: a1 }),
      opaqueBoth: Api.sameAudience('access-token', {
        other: 'access-token-new',
      }),
      reordered: Api.sameAudience(a1, { other: a2 }),
      singleAndArray: Api.sameAudience(single, { other: array }),
    }).toMatchInlineSnapshot(`
      {
        "broadened": false,
        "different": false,
        "opaqueAndJwt": false,
        "opaqueBoth": true,
        "reordered": true,
        "singleAndArray": true,
      }
    `)
  })
})

describe('dpopNonce', () => {
  for (const space of [' ', '\t']) {
    test(`reads use_dpop_nonce with ${JSON.stringify(space)} around the challenge separator`, () => {
      const response = new Response(null, {
        headers: {
          'dpop-nonce': 'nonce-1',
          'www-authenticate': `DPoP error${space}=${space}"use_dpop_nonce"`,
        },
        status: 401,
      })

      const nonce = Api.dpopNonce(response)

      expect(nonce).toMatchInlineSnapshot(`"nonce-1"`)
    })
  }

  test('accepts a mixed-case nonce error', () => {
    const response = new Response(null, {
      headers: {
        'dpop-nonce': 'next',
        'www-authenticate': 'DPoP error=Use_DPoP_Nonce',
      },
      status: 401,
    })

    expect(Api.dpopNonce(response)).toMatchInlineSnapshot(`"next"`)
  })

  for (const challenge of [
    'Bearer error=use_dpop_nonce',
    'DPoP realm="api", Bearer realm="other", error=use_dpop_nonce',
    'DPoP error="use_dpop_nonce_later"',
    'DPoP error_description="retry error=use_dpop_nonce"',
    'DPoP x-error=use_dpop_nonce',
  ]) {
    test(`ignores ${challenge}`, () => {
      const response = new Response(null, {
        headers: { 'dpop-nonce': 'next', 'www-authenticate': challenge },
        status: 401,
      })

      expect(Api.dpopNonce(response)).toMatchInlineSnapshot(`undefined`)
    })
  }

  test('reads the error of a DPoP challenge after another scheme', () => {
    const response = new Response(null, {
      headers: {
        'dpop-nonce': 'next',
        'www-authenticate':
          'Bearer realm="api", dPoP realm="other", error = use_dpop_nonce',
      },
      status: 401,
    })

    expect(Api.dpopNonce(response)).toMatchInlineSnapshot(`"next"`)
  })

  test('reads the nonce after a quoted parameter with a comma', () => {
    const response = new Response(null, {
      headers: {
        'dpop-nonce': 'next',
        'www-authenticate': 'DPoP realm="one, two", error=use_dpop_nonce',
      },
      status: 401,
    })

    expect(Api.dpopNonce(response)).toMatchInlineSnapshot(`"next"`)
  })
})

describe('resendable', () => {
  test('accepts an ArrayBuffer from another realm, such as an iframe', () => {
    const body: ArrayBuffer = Vm.runInNewContext('new ArrayBuffer(8)')

    expect(Api.resendable(body)).toMatchInlineSnapshot(`true`)
  })

  test('rejects a stream even with the tag of an ArrayBuffer', () => {
    const body = new ReadableStream()
    Object.defineProperty(body, Symbol.toStringTag, { value: 'ArrayBuffer' })

    expect(Api.resendable(body)).toMatchInlineSnapshot(`false`)
  })

  test('rejects a `Response`, whose `arrayBuffer` reads once', () => {
    const body = new Response('note') as unknown as BodyInit

    expect(Api.resendable(body)).toMatchInlineSnapshot(`false`)
  })
})

describe('refusesToken', () => {
  test('ignores a padded error and an unterminated parameter with escaped quotes', async () => {
    const response = new Response(null, {
      headers: {
        'www-authenticate': `DPoP error =${' '.repeat(15_000)}"invalid_dpop_proof", realm="${String.raw`\"`.repeat(2_000)}, error=invalid_token`,
      },
      status: 401,
    })

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`false`)
  })

  test('skips a comma-filled quoted realm before a padded error parameter', async () => {
    const response = new Response(null, {
      headers: {
        'www-authenticate': `Bearer realm="${','.repeat(15_000)}error=insufficient_scope", error =${' '.repeat(1_000)}invalid_token`,
      },
      status: 401,
    })

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`true`)
  })

  test('reads quoted pairs and ignores error text inside other parameters', async () => {
    const results = []
    for (const challenge of [
      String.raw`Bearer error="invalid\_token"`,
      'Bearer realm="error = invalid_token"',
      'Bearer error_description="not closed, error=invalid_token',
      'Bearer x-error = invalid_token',
      'Bearer error=invalid_token_suffix',
    ]) {
      const response = new Response(null, {
        headers: { 'www-authenticate': challenge },
        status: 401,
      })
      results.push(await Api.refusesToken(response))
    }
    expect(results).toMatchInlineSnapshot(`
      [
        true,
        false,
        false,
        false,
        false,
      ]
    `)
  })

  test('reads the JSON refusal when another parameter contains error text', async () => {
    const response = Response.json(
      { error: 'invalid_token' },
      {
        headers: { 'www-authenticate': 'Bearer realm="error = another"' },
        status: 401,
      },
    )
    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`true`)
  })

  for (const space of [' ', '\t']) {
    test(`reads invalid_token with ${JSON.stringify(space)} around the challenge separator`, async () => {
      const response = new Response(null, {
        headers: {
          'www-authenticate': `DPoP error${space}=${space}"invalid_token"`,
        },
        status: 401,
      })

      const refused = await Api.refusesToken(response)

      expect(refused).toMatchInlineSnapshot(`true`)
    })

    test(`keeps another challenge error with ${JSON.stringify(space)} around the separator over the body`, async () => {
      const response = Response.json(
        { error: 'invalid_token' },
        {
          headers: {
            'www-authenticate': `DPoP error${space}=${space}"insufficient_scope"`,
          },
          status: 401,
        },
      )

      const refused = await Api.refusesToken(response)

      expect(refused).toMatchInlineSnapshot(`false`)
    })
  }

  test('accepts a mixed-case token error', async () => {
    const response = new Response(null, {
      headers: { 'www-authenticate': 'Bearer error="Invalid_Token"' },
      status: 401,
    })

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`true`)
  })

  for (const challenge of [
    'Bearer error=invalid_token_format',
    'DPoP error="invalid_token_type"',
    'DPoP error_description="error=invalid_token, try again"',
    'DPoP x-error=invalid_token',
  ]) {
    test(`keeps the access token for ${challenge}`, async () => {
      const response = new Response(null, {
        headers: { 'www-authenticate': challenge },
        status: 401,
      })

      expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`false`)
    })
  }

  test('reads the error of a second challenge', async () => {
    const response = new Response(null, {
      headers: {
        'www-authenticate':
          'Bearer error="insufficient_scope", DPoP error=invalid_token',
      },
      status: 401,
    })

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`true`)
  })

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

  test('reads a JSON refusal with a UTF-8 byte order mark without a body stream', async () => {
    const body = '\uFEFF{"error":"invalid_token"}'
    const response = new Polyfill.Response(body, {
      headers: { 'content-type': 'application/json' },
      status: 401,
    })

    const refused = await Api.refusesToken(response)

    expect(refused).toMatchInlineSnapshot(`true`)
    expect(await response.text()).toMatchInlineSnapshot(
      `"\uFEFF{"error":"invalid_token"}"`,
    )
  })

  test('refuses for a 401 whose JSON body names invalid_token, without a body stream', async () => {
    // React Native's fetch gives the `Response` of whatwg-fetch, which has no body stream.
    const response = new Polyfill.Response(
      JSON.stringify({ error: 'invalid_token' }),
      {
        headers: { 'content-type': 'application/json' },
        status: 401,
      },
    )

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`true`)
  })

  test('does not refuse for a 401 whose JSON body exceeds 64 KiB, without a body stream', async () => {
    const response = new Polyfill.Response(
      JSON.stringify({
        error: 'invalid_token',
        padding: 'x'.repeat(64 * 1_024),
      }),
      {
        headers: { 'content-type': 'application/json' },
        status: 401,
      },
    )

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`false`)
  })

  test('does not refuse for a 401 whose JSON body exceeds 64 KiB', async () => {
    const response = Response.json(
      { error: 'invalid_token', padding: 'x'.repeat(64 * 1_024) },
      { status: 401 },
    )

    expect(await Api.refusesToken(response)).toMatchInlineSnapshot(`false`)
  })

  test('does not refuse for a 401 whose JSON body does not end', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"error":"invalid_token"'))
      },
    })
    const response = new Response(body, {
      headers: { 'content-type': 'application/json' },
      status: 401,
    })

    const started = Date.now()
    const refused = await Api.refusesToken(response)

    expect({ bounded: Date.now() - started < 5_000, refused })
      .toMatchInlineSnapshot(`
        {
          "bounded": true,
          "refused": false,
        }
      `)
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

  test('names the issuer setting instead of asking for another sign-in when the issuer differs', () => {
    const clientId = 'app'
    const claims = {
      aud: clientId,
      exp: Math.floor(Date.now() / 1000) + 60,
      iss: 'https://id.example.com',
      sub: 'user',
    }
    const payload = Base64.fromString(JSON.stringify(claims), {
      pad: false,
      url: true,
    })
    const tokens = {
      accessToken: 'access-token',
      expiresAt: 0,
      idToken: `header.${payload}.signature`,
      refreshToken: 'refresh-token',
    }

    expect(() =>
      Api.user(tokens, { clientId, issuer: 'https://proxy.example.com' }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Accounts.RequestError: Invalid ID token: the issuer differs from the expected origin. Check the \`issuer\` and \`url\` settings.]`,
    )
  })

  test('requires the issuer, this app alone, and a future expiry at sign-in', () => {
    const issuer = 'https://id.example.com'
    const clientId = 'app'
    const now = Math.floor(Date.now() / 1000)
    const claims = { aud: clientId, exp: now + 60, iss: issuer, sub: 'user' }
    const results = [
      {},
      { iss: 'https://other.example.com' },
      { iss: undefined },
      { aud: undefined },
      { aud: [clientId, 'other'] },
      { exp: undefined },
      { exp: now },
    ].map((fields) => {
      const payload = Base64.fromString(
        JSON.stringify({ ...claims, ...fields }),
        { pad: false, url: true },
      )
      try {
        return Api.user(
          {
            accessToken: 'token',
            expiresAt: 0,
            idToken: `e30.${payload}.signature`,
            refreshToken: 'refresh',
          },
          { clientId, issuer },
        ).id
      } catch (error) {
        return (error as RequestError).code
      }
    })
    expect(results).toMatchInlineSnapshot(`
      [
        "user",
        "server_error",
        "server_error",
        "server_error",
        "server_error",
        "server_error",
        "server_error",
      ]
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

  test('refreshed keeps the user, takes the role in the same organization from a refreshed ID token, and drops an organization that it names no more', () => {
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
      none: Api.refreshed(current, tokens(idToken({}))),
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
      unknownRole:
        Api.refreshed(
          current,
          tokens(idToken({ org_id: id, org_role: 'billing' })),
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
        "none": {
          "email": "user@example.com",
          "id": "user_1",
        },
        "other": true,
        "otherUser": true,
        "unknownRole": true,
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

  test('reads the user of an ID token whose exp passed within a minute, and throws server_error for one whose exp passed over a minute ago', () => {
    const now = Math.floor(Date.now() / 1_000)
    const read = (exp: number) => {
      const claims = { email: 'user@example.com', exp, sub: 'user_1' }
      const payload = Base64.fromString(JSON.stringify(claims), {
        pad: false,
        url: true,
      })
      try {
        return Api.user({
          accessToken: 'access-token',
          expiresAt: 0,
          idToken: `header.${payload}.signature`,
          refreshToken: 'refresh-token',
        }).id
      } catch (error) {
        return (error as RequestError).message
      }
    }

    expect({
      fresh: read(now + 600),
      overMinute: read(now - 61),
      withinMinute: read(now - 30),
    }).toMatchInlineSnapshot(`
      {
        "fresh": "user_1",
        "overMinute": "Expired ID token: the response holds an ID token whose \`exp\` has passed. Check the device clock, then sign in again.",
        "withinMinute": "user_1",
      }
    `)
  })
})

describe('tokens', () => {
  test('keeps the rotated refresh token and omits a non-string ID token', () => {
    const response = {
      access_token: 'access-token',
      expires_in: 300,
      id_token: {},
      refresh_token: 'rotated',
    } as unknown as Api.TokenResponse
    const { idToken, refreshToken } = Api.tokens(response)

    expect({ idToken, refreshToken }).toMatchInlineSnapshot(`
      {
        "idToken": undefined,
        "refreshToken": "rotated",
      }
    `)
  })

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

  test('throws server_error with status 200 for a response with an accessToken key but no access_token', () => {
    const response = {
      accessToken: 'access-token',
      refresh_token: 'refresh-token',
    } as unknown as Api.TokenResponse

    const error = (() => {
      try {
        return Api.tokens(response)
      } catch (error) {
        const { cause, code, status } = error as RequestError
        return { cause, code, status }
      }
    })()

    expect(error).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "code": "server_error",
        "status": 200,
      }
    `)
  })
})

describe('tokenHeaders', () => {
  test("signs a proof with the device's current `iat` for an app's API, and one 60 seconds earlier for Tempo ID, also at another address", async () => {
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
        { url: 'https://api.example.com/me' },
        { url: 'https://id.example.com/oauth2/userinfo' },
        // A route of Tempo ID through another address, such as the sessions' own URL of Tempo ID.
        {
          tempoId: true,
          url: 'https://proxy.example.com/v1/connection/disconnect',
        },
      ].map(async (options) => {
        const headers = await Api.tokenHeaders(auth, {
          accessToken,
          method: 'GET',
          ...options,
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
        60,
      ]
    `)
  })

  test('names the path at the issuer in the proof of a request to Tempo ID that `url` reaches at another address, and the URL itself for an API, also at the origin of `url`', async () => {
    const dpop = await Dpop.create()
    const auth = Accounts.from({
      clientId: 'https://app.example.com',
      dpop,
      issuer: 'https://id.example.com',
      url: 'http://127.0.0.1:8787',
    })
    const accessToken = [
      Base64.fromString(JSON.stringify({ alg: 'RS256' }), base64url),
      Base64.fromString(
        JSON.stringify({ cnf: { jkt: Dpop.thumbprint(dpop) } }),
        base64url,
      ),
      'signature',
    ].join('.')

    const proofs = await Promise.all([
      Api.dpop(auth, { method: 'POST', path: '/oauth2/token' }),
      // A path that starts with `//` names no other host.
      ...[
        'http://127.0.0.1:8787/v1/connection/disconnect?client_id=app',
        'http://127.0.0.1:8787//api.example.com/me',
      ].map((url) =>
        Api.tokenHeaders(auth, {
          accessToken,
          method: 'POST',
          tempoId: true,
          url,
        }),
      ),
      // An app can serve its own API at the origin of `url`, beside a proxy of Tempo ID.
      ...['http://127.0.0.1:8787/api/me', 'https://api.example.com/me'].map(
        (url) => Api.tokenHeaders(auth, { accessToken, method: 'POST', url }),
      ),
    ])

    expect(proofs.map((headers) => decodeJwt(headers.dpop!).htu))
      .toMatchInlineSnapshot(`
        [
          "https://id.example.com/oauth2/token",
          "https://id.example.com/v1/connection/disconnect",
          "https://id.example.com//api.example.com/me",
          "http://127.0.0.1:8787/api/me",
          "https://api.example.com/me",
        ]
      `)
  })
})

describe('machines.refusal', () => {
  const first = Symbol('first')
  const second = Symbol('second')

  /** Returns the start of the check `check` of the token of `digest`, which expires at 1,000. */
  const start = (check: symbol, digest: string) =>
    ({
      check,
      digest,
      expiresAt: 1_000,
      sessionId: 'session-1',
      type: 'check.start',
    }) as const

  /** Returns the token of `digest` after the refused token expired. */
  const token = (digest: string) => ({
    digest,
    now: 1_000,
    sessionId: 'session-1',
  })

  test('records the refusal of the token of a check, until the API answers that token with a success', () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send({ check: first, type: 'check.refused' })
    const refused = actor.getSnapshot()
    actor.send({
      current: false,
      digest: '0x2',
      sessionId: undefined,
      type: 'token.accepted',
    })
    const other = actor.getSnapshot().value
    actor.send({
      current: false,
      digest: '0x1',
      sessionId: undefined,
      type: 'token.accepted',
    })

    expect(refused.value).toMatchInlineSnapshot(`"refused"`)
    expect(machines.refuses(refused, token('0x1'))).toBe(true)
    expect(machines.refuses(refused, token('0x2'))).toBe(false)
    expect(other).toMatchInlineSnapshot(`"refused"`)
    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"idle"`)
    expect(actor.getSnapshot().context).toMatchInlineSnapshot(`
      {
        "checks": [],
        "digest": undefined,
        "expiresAt": undefined,
        "sessionId": undefined,
      }
    `)
  })

  test('records nothing for a check that ends after a success of its token', () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send({
      current: false,
      digest: '0x1',
      sessionId: undefined,
      type: 'token.accepted',
    })
    actor.send({ check: first, type: 'check.refused' })

    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"idle"`)
  })

  test('records only the latest check, when an earlier check ends after it started', () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send(start(second, '0x2'))
    actor.send({ check: first, type: 'check.refused' })
    const late = actor.getSnapshot().value
    actor.send({ check: second, type: 'check.refused' })

    expect(late).toMatchInlineSnapshot(`"checking"`)
    expect(machines.refuses(actor.getSnapshot(), token('0x1'))).toBe(false)
    expect(machines.refuses(actor.getSnapshot(), token('0x2'))).toBe(true)
  })

  test('records the refusal that one check of a token finds, when another check of that token found none', () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send(start(second, '0x1'))
    actor.send({ check: second, type: 'check.ended' })
    const pending = actor.getSnapshot().value
    actor.send({ check: first, type: 'check.refused' })

    expect(pending).toMatchInlineSnapshot(`"checking"`)
    expect(machines.refuses(actor.getSnapshot(), token('0x1'))).toBe(true)
  })

  test('keeps the refusal of a token, when a later check of that token finds none', () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send({ check: first, type: 'check.refused' })
    actor.send(start(second, '0x1'))
    actor.send({ check: second, type: 'check.ended' })

    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"refused"`)
    expect(machines.refuses(actor.getSnapshot(), token('0x1'))).toBe(true)
  })

  test('records nothing for a check that found no refusal', () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send({ check: first, type: 'check.ended' })

    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"idle"`)
    expect(machines.refuses(actor.getSnapshot(), token('0x1'))).toBe(false)
  })

  for (const { expected, name, options } of [
    {
      expected: true,
      name: 'the refused token after its expiry',
      options: { digest: '0x1', now: 1_000, sessionId: 'session-1' },
    },
    {
      expected: true,
      name: 'a later token of the session before the expiry of the refused token',
      options: { digest: '0x2', now: 999, sessionId: 'session-1' },
    },
    {
      expected: false,
      name: 'a later token of the session at the expiry of the refused token',
      options: { digest: '0x2', now: 1_000, sessionId: 'session-1' },
    },
    {
      expected: false,
      name: 'a token of another session',
      options: { digest: '0x2', now: 999, sessionId: 'session-2' },
    },
  ] satisfies readonly {
    expected: boolean
    name: string
    options: machines.refuses.Options
  }[])
    test(`refuses returns ${expected} for ${name}`, () => {
      const actor = createActor(machines.refusal).start()

      actor.send(start(first, '0x1'))
      actor.send({ check: first, type: 'check.refused' })

      expect(machines.refuses(actor.getSnapshot(), options)).toBe(expected)
    })

  test('refuses no other token without a session ID, when the refused token holds none', () => {
    const actor = createActor(machines.refusal).start()

    actor.send({ ...start(first, '0x1'), sessionId: undefined })
    actor.send({ check: first, type: 'check.refused' })

    expect(
      machines.refuses(actor.getSnapshot(), {
        digest: '0x2',
        now: 999,
        sessionId: undefined,
      }),
    ).toBe(false)
  })

  test('clears the refusal at a success of another token of its session, which the session no longer holds', () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send({ check: first, type: 'check.refused' })
    actor.send({
      current: false,
      digest: '0x2',
      sessionId: 'session-1',
      type: 'token.accepted',
    })

    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"idle"`)
  })

  test("clears the refusal at a success of the session's current token, which replaced the refused token", () => {
    const actor = createActor(machines.refusal).start()

    actor.send(start(first, '0x1'))
    actor.send({ check: first, type: 'check.refused' })
    actor.send({
      current: true,
      digest: '0x2',
      sessionId: undefined,
      type: 'token.accepted',
    })

    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"idle"`)
  })

  test('reaches every state along its shortest paths, handles every event type, and ends in no transient state', () => {
    const snapshots = getShortestPaths(machines.refusal, traversal).map(
      (path) => path.state,
    )

    const reached = new Set(snapshots.map((snapshot) => snapshot.value))
    const handled = new Set(
      snapshots.flatMap((snapshot) =>
        traversal
          .events(snapshot)
          .filter((event) => snapshot.can(event))
          .map((event) => event.type),
      ),
    )

    expect([...reached].sort()).toMatchInlineSnapshot(`
      [
        "checking",
        "idle",
        "refused",
      ]
    `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
    for (const snapshot of snapshots)
      expect(snapshot.matches('idle')).toBe(
        snapshot.context.digest === undefined,
      )
  })

  /** The events of each type that the runner sends from a snapshot. */
  const events: {
    [type in machines.refusal.Event['type']]: (
      snapshot: machines.refusal.Snapshot,
    ) => readonly machines.refusal.Event[]
  } = {
    'check.ended': (snapshot) =>
      snapshot.context.checks.map((check) => ({ check, type: 'check.ended' })),
    'check.refused': (snapshot) =>
      snapshot.context.checks.map((check) => ({
        check,
        type: 'check.refused',
      })),
    'check.start': (snapshot) =>
      snapshot.context.checks.includes(second)
        ? []
        : snapshot.context.checks.includes(first)
          ? [start(second, '0x1'), start(second, '0x2')]
          : [start(first, '0x1')],
    'token.accepted': () => [
      {
        current: false,
        digest: '0x1',
        sessionId: undefined,
        type: 'token.accepted',
      },
    ],
  }

  /** The traversal of the machine's graph. */
  const traversal = {
    events: (snapshot: machines.refusal.Snapshot) =>
      Object.values(events).flatMap((fn) => fn(snapshot)),
    serializeState: (snapshot: machines.refusal.Snapshot) =>
      JSON.stringify([
        snapshot.value,
        snapshot.context.checks.length,
        snapshot.context.digest,
      ]),
  }
})

describe('refresh', () => {
  test('re-signs client assertion and DPoP proof after a slow prepare, and counts token lifetime from dispatch', async () => {
    let receivedAssertion: string | undefined
    let receivedDpop: string | undefined
    const server = Http.createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => {
        body += chunk
      })
      request.on('end', () => {
        const parameters = new URLSearchParams(body)
        receivedAssertion = parameters.get('client_assertion') ?? undefined
        receivedDpop =
          typeof request.headers.dpop === 'string'
            ? request.headers.dpop
            : undefined
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: 'access-token-2',
            expires_in: 60,
            refresh_token: 'refresh-token-2',
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    const { privateKey } = await generateKeyPair('ES256', {
      extractable: true,
    })
    const signer = ClientAssertion.fromPrivateKey({
      expiresIn: 60,
      privateKey: await exportJWK(privateKey),
    })
    const signedAssertions: string[] = []
    const dpop = await Dpop.create()
    const auth = Accounts.from({
      async clientAssertion(context) {
        const jwt = await signer(context)
        signedAssertions.push(jwt)
        return jwt
      },
      clientId: 'https://app.example.com',
      dpop,
      url,
    })
    let preparedAt: number | undefined
    let dispatchedAt: number | undefined

    const result = await Api.refresh(auth, {
      async prepare() {
        const startedAt = Date.now()
        await expect
          .poll(() => Date.now() - startedAt, { interval: 50, timeout: 5_000 })
          .toBeGreaterThan(1_100)
        preparedAt = Date.now()
      },
      refreshToken: 'refresh-token-1',
      sent() {
        dispatchedAt = Date.now()
        return undefined
      },
    }).finally(() => server.close())

    const firstClaims = decodeJwt(signedAssertions[0]!)
    const sentClaims = decodeJwt(receivedAssertion!)
    const dpopClaims = decodeJwt(receivedDpop!)
    expect({
      freshAssertion:
        signedAssertions.length === 2 &&
        receivedAssertion === signedAssertions[1] &&
        sentClaims.jti !== firstClaims.jti &&
        sentClaims.iat! >= Math.floor(preparedAt! / 1000),
      freshDpop: dpopClaims.iat! >= Math.floor(preparedAt! / 1000) - 60,
      lifetimePreserved: result.expiresAt >= dispatchedAt! + 59_000,
    }).toMatchInlineSnapshot(`
      {
        "freshAssertion": true,
        "freshDpop": true,
        "lifetimePreserved": true,
      }
    `)
  })
})

describe('unloaded', () => {
  test('throws `server_error` with status 0 for code that fails to load while the runtime reports no offline state', () => {
    const cause = new TypeError('Failed to fetch dynamically imported module')

    const errors = [undefined, 'revocation'].map((noun) => {
      try {
        return Api.unloaded(cause, { noun })
      } catch (error) {
        return error as RequestError
      }
    })

    expect(
      errors.map((error) => ({
        cause: error.cause === cause,
        code: (error as Partial<RequestError>).code,
        message: error.message,
        name: error.name,
        status: (error as Partial<RequestError>).status,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "cause": true,
          "code": "server_error",
          "message": "The code of the sign-in did not load. Check the connection, then load the app again.",
          "name": "Accounts.RequestError",
          "status": 0,
        },
        {
          "cause": true,
          "code": "server_error",
          "message": "The code of the revocation did not load. Check the connection, then load the app again.",
          "name": "Accounts.RequestError",
          "status": 0,
        },
      ]
    `)
  })
})
