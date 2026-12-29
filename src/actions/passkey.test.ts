/**
 * Runs `Actions.passkey.register` and `Actions.passkey.prepare` against a scripted Tempo ID, and
 * checks the tokens and the ceremonies of their authorizations.
 * @module
 */
import { Base64, Bytes } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { Authentication, Registration } from 'ox/webauthn'
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import type { Config, RequestError } from '../Accounts.js'
import * as Dpop from '../internal/Dpop.js'
import * as RegistrationOptions from '../internal/Registration.js'
import * as Passkey from './passkey.js'

const base64url = { pad: false, url: true } as const

/** The lifetime of the access token that the scripted Tempo ID issues, in seconds. */
const lifetime = 300

/**
 * Returns the configuration of an instance whose `fetch` answers as Tempo ID, the ceremonies of an
 * authenticator, and the times at which the verify request arrived and its response returned.
 */
async function setup() {
  const owner = Account.fromSecp256k1(
    '0x0123456789012345678901234567890123456789012345678901234567890123',
  )
  const accessKey = Account.fromSecp256k1(
    '0x0123456789012345678901234567890123456789012345678901234567890124',
  )
  const keyAuthorization = KeyAuthorization.toRpc(
    await owner.signKeyAuthorization(
      { address: accessKey.address, type: 'secp256k1' },
      { chainId: 42431n },
    ),
  )
  const idToken = `e30.${Base64.fromString(
    JSON.stringify({
      aud: 'example',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'https://id.example.com',
      sub: 'user_1',
    }),
    base64url,
  )}.signature`

  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey)
  const rawId = Bytes.fromString('credential-1')
  const id = Base64.fromBytes(rawId, base64url)
  const buffer = (value: string) =>
    Bytes.fromString(value).buffer as ArrayBuffer
  const createFn = () =>
    Promise.resolve({
      authenticatorAttachment: 'platform',
      id,
      rawId: rawId.buffer,
      response: {
        attestationObject: buffer('attestation'),
        authenticatorData: buffer('authenticator-data'),
        clientDataJSON: buffer('{"type":"webauthn.create"}'),
        getPublicKey: () => spki,
      },
      type: 'public-key',
    })
  // A DER signature of two 32-byte integers. The scripted Tempo ID verifies nothing.
  const signature = new Uint8Array([
    0x30,
    0x44,
    0x02,
    0x20,
    ...new Uint8Array(32).fill(0x11),
    0x02,
    0x20,
    ...new Uint8Array(32).fill(0x22),
  ])
  const getFn = () =>
    Promise.resolve({
      authenticatorAttachment: 'platform',
      id,
      rawId: rawId.buffer,
      response: {
        authenticatorData: buffer('authenticator-data'),
        clientDataJSON: buffer('{"type":"webauthn.get","challenge":"x"}'),
        signature: signature.buffer,
      },
      type: 'public-key',
    })

  // When the verify request arrived and its response returned, in milliseconds.
  const verify = { arrivedAt: 0, returnedAt: 0 }
  const fetch = (async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input))
    if (pathname === '/v1/account/passkey/options')
      return Response.json({
        options: Registration.serializeOptions(
          Registration.getOptions({
            challenge: '0x01',
            name: 'user@example.com',
            rp: { id: 'example.com', name: 'Example' },
          }),
        ),
        proof: {
          options: Authentication.serializeOptions(
            Authentication.getOptions({
              challenge: '0x02',
              rpId: 'example.com',
            }),
          ),
        },
      })
    if (pathname === '/v1/account/passkey/verify') {
      // Tempo ID issues the tokens at the arrival of the request, and the response returns later,
      // as on a slow network.
      const arrivedAt = Date.now()
      while (Date.now() < arrivedAt + 20) await Promise.resolve()
      verify.arrivedAt = arrivedAt
      verify.returnedAt = Date.now()
      return Response.json({
        address: owner.address,
        authorization: {
          account: owner.address,
          key_authorization: keyAuthorization,
          tokens: {
            access_token: 'access-token',
            expires_in: lifetime,
            id_token: idToken,
            refresh_token: 'refresh-token',
          },
          type: 'tokens',
        },
        id,
      })
    }
    throw new Error(`Unexpected request to ${pathname}.`)
  }) as typeof globalThis.fetch

  const auth = {
    chainId: 42431,
    clientId: 'example',
    fetch,
    redirectUri: 'https://app.example.com/',
    scope: 'openid email offline_access',
    url: 'https://id.example.com',
  } as Config
  return {
    accessKey,
    auth,
    createFn,
    getFn,
    idToken,
    keyAuthorization,
    owner,
    verify,
  }
}

describe('register', () => {
  test('keeps a verify refusal without a reason even if its description names an organization', async () => {
    const { accessKey, auth, createFn, getFn } = await setup()
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname !== '/v1/account/passkey/verify')
        return auth.fetch!(input, init)
      return Response.json(
        {
          error: 'invalid_grant',
          error_description:
            'SSO required: org_7Hq2LmN9pR4sT6vW8xY0zA1b requires sign-in through its SSO provider.',
        },
        { status: 400 },
      )
    }) as typeof globalThis.fetch

    const result = await Passkey.register(
      { ...auth, fetch },
      {
        accessKey: { account: accessKey, expiry: 0 },
        createFn: createFn as never,
        getFn: getFn as never,
      },
    ).catch((error: RequestError) => [error.code, error.reason])

    expect(result).toMatchInlineSnapshot(`
      [
        "invalid_grant",
        undefined,
      ]
    `)
  })

  test("counts the lifetime of the access token from the start of the verify request, so a slow response ends no later than the token's expiry", async () => {
    const { accessKey, auth, createFn, getFn, verify } = await setup()

    const result = await Passkey.register(auth, {
      accessKey: { account: accessKey, expiry: 0 },
      createFn: createFn as never,
      getFn: getFn as never,
    })

    expect({
      delayed: verify.returnedAt - verify.arrivedAt >= 20,
      expiresAtOrBeforeExpiry:
        result.authorization.expiresAt <= verify.arrivedAt + lifetime * 1000,
    }).toMatchInlineSnapshot(`
      {
        "delayed": true,
        "expiresAtOrBeforeExpiry": true,
      }
    `)
  })

  test("names `sessionId` in the options request, and throws Tempo ID's session_changed before any prompt", async () => {
    const bodies: unknown[] = []
    const ceremonies: string[] = []
    const auth = {
      chainId: 42431,
      clientId: 'example',
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return Promise.resolve(
          Response.json(
            {
              error: 'invalid_request',
              error_description:
                'Changed session: the signed-in account differs from the one that this page showed. Reload the page, and check the account before the decision.',
              field: 'session_id',
              reason: 'session_changed',
            },
            { status: 409 },
          ),
        )
      }) as typeof globalThis.fetch,
      redirectUri: 'https://app.example.com/',
      scope: 'openid email offline_access',
      url: 'https://id.example.com',
    } as Config

    const error = (await Passkey.register(auth, {
      createFn: (() => {
        ceremonies.push('create')
        return Promise.reject(new Error('Unexpected ceremony.'))
      }) as never,
      sessionId: 'session_1',
    }).catch((error: unknown) => error)) as RequestError

    expect({
      bodies,
      ceremonies,
      reason: error.reason,
      status: error.status,
    }).toMatchInlineSnapshot(`
      {
        "bodies": [
          {
            "chain": 42431,
            "session_id": "session_1",
          },
        ],
        "ceremonies": [],
        "reason": "session_changed",
        "status": 409,
      }
    `)
  })

  describe('without an access key', () => {
    /** Registers on `auth`'s chain, and returns the chains, the ceremonies, and the result. */
    async function run(
      options: {
        chain?: number | string | undefined
        chainId?: number | undefined
        /** The chains that the scripted Tempo ID does not list. */
        unlisted?: readonly (number | string)[] | undefined
        withRegistration?: boolean | undefined
      } = {},
    ) {
      const { chain, chainId = 1337, unlisted = [] } = options
      const { auth, createFn, getFn } = await setup()
      const calls: string[] = []
      const config = {
        ...auth,
        chainId,
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const { chain } = JSON.parse(String(init?.body)) as {
            chain?: number | string | undefined
          }
          const step = new URL(String(input)).pathname.split('/').at(-1)
          calls.push(`${step} ${chain ?? 'none'}`)
          if (chain !== undefined && unlisted.includes(chain))
            return Promise.resolve(
              Response.json(
                {
                  error: 'invalid_request',
                  error_description: 'Invalid request. No chain has the name.',
                  field: 'chain',
                  reason: 'invalid_field',
                },
                { status: 400 },
              ),
            )
          return auth.fetch!(input, init)
        }) as typeof globalThis.fetch,
      } as Config
      const registration = options.withRegistration
        ? await RegistrationOptions.request(auth)
        : undefined

      const result = await Passkey.register(config, {
        chain,
        createFn: (() => {
          calls.push('create')
          return createFn()
        }) as never,
        getFn: (() => {
          calls.push('get')
          return getFn()
        }) as never,
        registration,
      }).catch((error: unknown) => error as RequestError)
      return {
        calls,
        ...('reason' in result ? { reason: result.reason } : {}),
      }
    }

    test("names the instance's chain in both requests, so the passkey owns its account there", async () => {
      expect(await run()).toMatchInlineSnapshot(`
        {
          "calls": [
            "options 1337",
            "create",
            "get",
            "verify 1337",
          ],
        }
      `)
    })

    test('names `chain` in place of the chain of the instance', async () => {
      expect(await run({ chain: 'testnet' })).toMatchInlineSnapshot(`
        {
          "calls": [
            "options testnet",
            "create",
            "get",
            "verify testnet",
          ],
        }
      `)
    })

    test('throws the refusal of an unlisted `chain` before any prompt', async () => {
      expect(await run({ chain: 'nowhere', unlisted: ['nowhere'] }))
        .toMatchInlineSnapshot(`
        {
          "calls": [
            "options nowhere",
          ],
          "reason": "invalid_field",
        }
      `)
    })

    test('registers without a chain where Tempo ID does not list the chain of the instance', async () => {
      expect(await run({ unlisted: [1337] })).toMatchInlineSnapshot(`
        {
          "calls": [
            "options 1337",
            "options none",
            "create",
            "get",
            "verify none",
          ],
        }
      `)
    })

    test("uses a sign-in's registration options on testnet, and requests its own on a chain that Tempo ID can refuse, unless it refuses the chain", async () => {
      expect({
        local: await run({ withRegistration: true }),
        testnet: await run({ chainId: 42431, withRegistration: true }),
        unlisted: await run({ unlisted: [1337], withRegistration: true }),
      }).toMatchInlineSnapshot(`
        {
          "local": {
            "calls": [
              "options 1337",
              "create",
              "get",
              "verify 1337",
            ],
          },
          "testnet": {
            "calls": [
              "create",
              "get",
              "verify 42431",
            ],
          },
          "unlisted": {
            "calls": [
              "options 1337",
              "create",
              "get",
              "verify none",
            ],
          },
        }
      `)
    })
  })

  test('reports supersession when the proof prompt closes after a sign-out', async () => {
    const { accessKey, auth, createFn, verify } = await setup()
    const change = new AbortController()

    const error = await Passkey.register(auth, {
      accessKey: { account: accessKey, expiry: 0 },
      createFn: createFn as never,
      getFn: () => {
        change.abort()
        return Promise.reject(
          new DOMException('The prompt closed.', 'NotAllowedError'),
        )
      },
      superseded: () => change.signal.aborted,
    }).catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SupersededError: Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.]`,
    )
    expect(verify.arrivedAt).toMatchInlineSnapshot(`0`)
  })

  test('stops before its next request once a change supersedes the registration, also where the options hold no proof', async () => {
    const { accessKey, auth, createFn, getFn } = await setup()
    const register = async (change: 'before' | 'create' | 'dismissed') => {
      const paths: string[] = []
      let superseded = change === 'before'
      const error = await Passkey.register(
        {
          ...auth,
          fetch: async (input, init) => {
            paths.push(new URL(String(input)).pathname)
            const response = await auth.fetch!(input, init)
            const { options } = await response.json()
            return Response.json({ options })
          },
        },
        {
          accessKey: { account: accessKey, expiry: 0 },
          createFn: (() => {
            superseded = true
            if (change === 'create') return createFn()
            return Promise.reject(
              new DOMException('The prompt closed.', 'NotAllowedError'),
            )
          }) as never,
          getFn: getFn as never,
          superseded: () => superseded,
        },
      ).catch((error: Error) => error.name)
      return { error, paths }
    }

    expect({
      before: await register('before'),
      create: await register('create'),
      dismissed: await register('dismissed'),
    }).toMatchInlineSnapshot(`
      {
        "before": {
          "error": "Accounts.SupersededError",
          "paths": [],
        },
        "create": {
          "error": "Accounts.SupersededError",
          "paths": [
            "/v1/account/passkey/options",
          ],
        },
        "dismissed": {
          "error": "Accounts.SupersededError",
          "paths": [
            "/v1/account/passkey/options",
          ],
        },
      }
    `)
  })

  test('returns challengeError once a change supersedes the registration while Tempo ID answers the challenge', async () => {
    const { accessKey, auth, createFn, getFn, idToken, owner } = await setup()
    const revoked: string[] = []
    let superseded = false

    const result = await Passkey.register(
      {
        ...auth,
        fetch: (input, init) => {
          const { pathname } = new URL(String(input))
          if (pathname === '/oauth2/revoke') {
            revoked.push(new URLSearchParams(String(init?.body)).get('token')!)
            return Promise.resolve(new Response(null))
          }
          if (pathname !== '/v1/authorize') return auth.fetch!(input, init)
          superseded = true
          return Promise.resolve(
            Response.json({
              account: owner.address,
              challenge_signature: `0x${'ab'.repeat(65)}`,
              tokens: {
                access_token: 'challenge-access-token',
                expires_in: lifetime,
                id_token: idToken,
                refresh_token: 'challenge-refresh-token',
              },
              type: 'tokens',
            }),
          )
        },
      },
      {
        accessKey: { account: accessKey, expiry: 0 },
        challenge: 'hello',
        createFn: createFn as never,
        getFn: getFn as never,
        superseded: () => superseded,
      },
    )

    expect({
      cause: (result.challengeError?.cause as Error | undefined)?.name,
      revoked,
      signature: result.authorization.challengeSignature,
    }).toMatchInlineSnapshot(`
      {
        "cause": "Accounts.SupersededError",
        "revoked": [
          "challenge-refresh-token",
        ],
        "signature": undefined,
      }
    `)
  })

  test('throws SupersededError, and sends no verify request, once a change supersedes the registration during its DPoP proof', async () => {
    const { accessKey, auth, createFn, getFn } = await setup()
    const key = await Dpop.create()
    const paths: string[] = []
    let superseded = false

    const error = await Passkey.register(
      {
        ...auth,
        dpop: {
          jwk: key.jwk,
          // The proof reads the private key after both ceremonies, and signs asynchronously.
          get privateKey() {
            superseded = true
            return key.privateKey
          },
        },
        fetch: (input, init) => {
          paths.push(new URL(String(input)).pathname)
          return auth.fetch!(input, init)
        },
      },
      {
        accessKey: { account: accessKey, expiry: 0 },
        createFn: createFn as never,
        getFn: getFn as never,
        superseded: () => superseded,
      },
    ).catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SupersededError: Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.]`,
    )
    expect(paths).toMatchInlineSnapshot(`
      [
        "/v1/account/passkey/options",
      ]
    `)
  })

  test("returns the refusal of the challenge's tokens without an access token or a lifetime as challengeError, and revokes their refresh token", async () => {
    const { accessKey, auth, createFn, getFn, idToken, owner } = await setup()
    const requests: string[] = []
    const revoked: string[] = []
    // Answers the challenge as a proxy could, with `tokens` that hold no lifetime and an empty access
    // token. The registration's own verify response holds no challenge signature.
    const respond = (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input))
      if (pathname === '/v1/authorize')
        return Response.json({
          account: owner.address,
          challenge_signature: `0x${'ab'.repeat(65)}`,
          tokens: {
            accessToken: '',
            idToken,
            refreshToken: 'challenge-refresh-token',
          },
          type: 'tokens',
        })
      if (pathname === '/oauth2/revoke') {
        revoked.push(new URLSearchParams(String(init?.body)).get('token')!)
        return new Response(null)
      }
      return auth.fetch!(input, init)
    }

    const result = await Passkey.register(
      {
        ...auth,
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const { pathname } = new URL(String(input))
          requests.push(`${init?.method ?? 'GET'} ${pathname}`)
          return Promise.resolve().then(() => respond(input, init))
        }) as typeof globalThis.fetch,
      },
      {
        accessKey: { account: accessKey, expiry: 0 },
        challenge: 'hello',
        createFn: createFn as never,
        getFn: getFn as never,
      },
    )

    expect({
      code: result.challengeError?.code,
      message: result.challengeError?.message,
      status: result.challengeError?.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.",
        "status": 200,
      }
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/account/passkey/options",
        "POST /v1/account/passkey/verify",
        "POST /v1/authorize",
        "POST /oauth2/revoke",
      ]
    `)
    expect(revoked).toMatchInlineSnapshot(`
      [
        "challenge-refresh-token",
      ]
    `)
  })

  test('refuses an account in the verify response that is no address with server_error, and revokes its refresh token', async () => {
    const { accessKey, auth, createFn, getFn } = await setup()
    const revoked: string[] = []
    // Answers the verify request as a proxy could, with an authorization whose account is no
    // address.
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input))
      if (pathname === '/oauth2/revoke') {
        revoked.push(new URLSearchParams(String(init?.body)).get('token')!)
        return new Response(null)
      }
      const response = await auth.fetch!(input, init)
      if (pathname !== '/v1/account/passkey/verify') return response
      const body = await response.json()
      return Response.json({
        ...body,
        authorization: { ...body.authorization, account: 'invalid' },
      })
    }) as typeof globalThis.fetch

    const result = await Passkey.register(
      { ...auth, fetch },
      {
        accessKey: { account: accessKey, expiry: 0 },
        createFn: createFn as never,
        getFn: getFn as never,
      },
    ).then(
      () => undefined,
      (error: RequestError) => ({
        code: error.code,
        message: error.message,
        name: error.name,
        status: error.status,
      }),
    )

    expect(result).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "Account mismatch: Tempo ID signed the access key for another account than the new passkey. The passkey is registered, so sign in with it.",
        "name": "Accounts.RequestError",
        "status": 200,
      }
    `)
    expect(revoked).toMatchInlineSnapshot(`
      [
        "refresh-token",
      ]
    `)
  })
})

describe('prepare', () => {
  test('throws a refusal of its options at each sign-in within 4 minutes, and requests them once', async () => {
    const requests: string[] = []
    const auth = {
      chainId: 42431,
      clientId: 'example',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return Promise.resolve(
          Response.json(
            {
              error: 'access_denied',
              error_description:
                "Passkey not permitted: the app's realms do not cover this page.",
              reason: 'passkey_not_permitted',
            },
            { status: 403 },
          ),
        )
      }) as typeof globalThis.fetch,
      redirectUri: 'https://app.example.com/',
      scope: 'openid email offline_access',
      url: 'https://id.example.com',
    } as Config

    const prepared = Passkey.prepare(auth, { available: true })
    await prepared.available
    await expect.poll(() => requests.length).toBe(1)
    const errors = [
      await prepared.signIn().catch((error: unknown) => error),
      await prepared.signIn().catch((error: unknown) => error),
    ]

    expect(errors.map((error) => (error as RequestError).reason))
      .toMatchInlineSnapshot(`
        [
          "passkey_not_permitted",
          "passkey_not_permitted",
        ]
      `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/auth/passkey/options",
      ]
    `)
  })

  test("signs the passkey step that follows the sign-in with the ceremony of its signIn, as a configurable account's sign-in returns", async () => {
    const { accessKey, getFn, idToken, keyAuthorization, owner } = await setup()
    const ceremonies: string[] = []
    const requests: string[] = []
    const options = Authentication.serializeOptions(
      Authentication.getOptions({ challenge: '0x03', rpId: 'example.com' }),
    )
    // Answers each request as Tempo ID does, for a configurable account's sign-in.
    const respond = (pathname: string) => {
      if (pathname === '/v1/auth/passkey/options')
        return Response.json({ options })
      // The sign-in's assertion binds no account, so the response holds the passkey step.
      if (pathname === '/v1/auth/passkey/verify')
        return Response.json({
          result: {
            authorization: { next: { options, type: 'webAuthn' } },
            type: 'authorization',
          },
          user: { id: 'user_1' },
        })
      if (pathname === '/v1/authorize')
        return Response.json({
          account: owner.address,
          key_authorization: keyAuthorization,
          tokens: {
            access_token: 'access-token',
            expires_in: lifetime,
            id_token: idToken,
            refresh_token: 'refresh-token',
          },
          type: 'tokens',
        })
      throw new Error(`Unexpected request to ${pathname}.`)
    }
    const auth = {
      chainId: 42431,
      clientId: 'example',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input))
        requests.push(`${init?.method ?? 'GET'} ${pathname}`)
        return Promise.resolve().then(() => respond(pathname))
      }) as typeof globalThis.fetch,
      redirectUri: 'https://app.example.com/',
      scope: 'openid email offline_access',
      url: 'https://id.example.com',
    } as Config

    const prepared = Passkey.prepare(auth, {
      accessKey: { account: accessKey, expiry: 0 },
    })
    const result = await prepared.signIn({
      getFn: (() => {
        ceremonies.push('passkey')
        return getFn()
      }) as never,
    })

    expect('next' in result).toMatchInlineSnapshot(`false`)
    expect(ceremonies).toMatchInlineSnapshot(`
      [
        "passkey",
        "passkey",
      ]
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/realms",
        "POST /v1/auth/passkey/options",
        "POST /v1/auth/passkey/verify",
        "POST /v1/authorize",
      ]
    `)
  })

  test('refuses tokens without an access token or a lifetime in the verify response, and revokes their refresh token', async () => {
    const { getFn, idToken } = await setup()
    const requests: string[] = []
    const options = Authentication.serializeOptions(
      Authentication.getOptions({ challenge: '0x03', rpId: 'example.com' }),
    )
    // Answers as a proxy could, with `tokens` that hold no lifetime and an empty access token.
    const respond = (pathname: string) => {
      if (pathname === '/v1/auth/passkey/options')
        return Response.json({ options })
      if (pathname === '/v1/auth/passkey/verify')
        return Response.json({
          result: {
            authorization: {
              tokens: {
                accessToken: '',
                idToken,
                refreshToken: 'refresh-token',
              },
              type: 'tokens',
            },
            type: 'authorization',
          },
          user: { id: 'user_1' },
        })
      if (pathname === '/oauth2/revoke') return new Response(null)
      throw new Error(`Unexpected request to ${pathname}.`)
    }
    const auth = {
      chainId: 42431,
      clientId: 'example',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input))
        requests.push(`${init?.method ?? 'GET'} ${pathname}`)
        return Promise.resolve().then(() => respond(pathname))
      }) as typeof globalThis.fetch,
      redirectUri: 'https://app.example.com/',
      scope: 'openid email offline_access',
      url: 'https://id.example.com',
    } as Config

    const result = await Passkey.signIn(auth, { getFn: getFn as never }).then(
      (value) => ({ expiresAt: 'next' in value ? null : value.expiresAt }),
      (error: RequestError) => ({
        code: error.code,
        message: error.message,
        signedIn: error.signedIn,
        status: error.status,
      }),
    )

    expect(result).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.",
        "signedIn": true,
        "status": 200,
      }
    `)
    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /v1/auth/passkey/options",
        "POST /v1/auth/passkey/verify",
        "POST /oauth2/revoke",
      ]
    `)
  })
})
