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
})

describe('prepare', () => {
  for (const kind of ['duration', 'timestamp'] as const)
    test(`discards prepared options after the access key's ${kind} expires`, async () => {
      const { accessKey, auth } = await setup()
      const requests: string[] = []
      const expiries: number[] = []
      const options = Authentication.serializeOptions(
        Authentication.getOptions({ challenge: '0x03', rpId: 'example.com' }),
      )
      const prepared = Passkey.prepare(
        {
          ...auth,
          fetch: (input, init) => {
            const path = new URL(String(input)).pathname
            requests.push(path)
            if (path !== '/v1/auth/passkey/options')
              throw new Error(`Unexpected request to ${path}.`)
            const body = JSON.parse(String(init?.body))
            expiries.push(
              Number(body.continue.authorize.key_authorization.expiry),
            )
            return Promise.resolve(Response.json({ options }))
          },
        },
        {
          accessKey: {
            account: accessKey,
            expiry:
              kind === 'timestamp' ? Math.floor(Date.now() / 1000) + 2 : '2s',
          },
          available: true,
        },
      )
      await expect.poll(() => expiries.length).toBe(1)
      await expect
        .poll(() => Date.now() >= expiries[0]! * 1000, { timeout: 5000 })
        .toBe(true)

      let prompts = 0
      const error = await prepared
        .signIn({
          getFn: () => {
            prompts++
            return Promise.reject(
              new DOMException('Closed.', 'NotAllowedError'),
            )
          },
        })
        .catch((error: unknown) => error)
      if (!(error instanceof Error)) throw new Error('Expected a refusal.')

      if (kind === 'timestamp') {
        expect((error as RequestError).reason).toMatchInlineSnapshot(
          `"expiry_passed"`,
        )
        expect(prompts).toMatchInlineSnapshot(`0`)
        expect(requests).toMatchInlineSnapshot(`
          [
            "/v1/auth/passkey/options",
          ]
        `)
      } else {
        expect(error.name).toMatchInlineSnapshot(`"AbortError"`)
        expect(prompts).toMatchInlineSnapshot(`1`)
        expect(expiries[1]! > expiries[0]!).toMatchInlineSnapshot(`true`)
        expect(requests).toMatchInlineSnapshot(`
          [
            "/v1/auth/passkey/options",
            "/v1/auth/passkey/options",
          ]
        `)
      }
    })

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
})
