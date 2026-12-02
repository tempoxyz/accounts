/**
 * Tests the lifetime of a headless sign-in's access key: its read from the authorization request,
 * and its record on the authorization that the response returns. Also the refusal of tokens of no
 * organization for a sign-in that named one.
 * @module
 */
import { Base64, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import type { Authorization } from './Authorization.js'
import * as Headless from './Headless.js'

const ownerKey =
  '0x0123456789012345678901234567890123456789012345678901234567890123'

const accessKey = Account.fromSecp256k1(
  '0x0123456789012345678901234567890123456789012345678901234567890124',
)

/** The expiry that each request names, in Unix seconds. */
const expiry = 2_000_000_000

describe('lifetime', () => {
  test('returns none without an access key', () => {
    expect(Headless.lifetime({})).toMatchInlineSnapshot(`undefined`)
  })

  test('returns none for an access key that never expires', () => {
    expect(
      Headless.lifetime({ key_authorization: { expiry: 0 } }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test("returns the request's expiry, and the seconds from now to it", () => {
    const now = Math.floor(Date.now() / 1000)
    const lifetime = Headless.lifetime({
      key_authorization: { expiry: now + 3600 },
    })

    // The call reads the clock again, so a second can pass between the two reads.
    expect({
      expiry: lifetime && lifetime.expiry - now,
      seconds: lifetime && lifetime.seconds >= 3599 && lifetime.seconds <= 3600,
    }).toMatchInlineSnapshot(`
      {
        "expiry": 3600,
        "seconds": true,
      }
    `)
  })
})

describe('withLifetime', () => {
  test("records the request's seconds on an access key that the response granted the request's expiry", () => {
    const authorization = authorized({ expiry })

    const result = Headless.withLifetime(authorization, {
      lifetime: { expiry, seconds: 3600 },
    })

    expect(result.accessKey.lifetime).toMatchInlineSnapshot(`3600`)
  })

  test('records no lifetime on an access key whose granted expiry is earlier than the request', () => {
    const authorization = authorized({ expiry: expiry - 60 })

    const result = Headless.withLifetime(authorization, {
      lifetime: { expiry, seconds: 3600 },
    })

    expect(result.accessKey.lifetime).toMatchInlineSnapshot(`undefined`)
  })

  test('returns the authorization as it is without a lifetime', () => {
    const authorization = authorized({ expiry })

    const result = Headless.withLifetime(authorization, { lifetime: undefined })

    expect(result === authorization).toMatchInlineSnapshot(`true`)
  })
})

/** Returns an authorization whose access key the owner signed with \`options.expiry\`. */
function authorized(options: { expiry: number }): Authorization {
  const owner = Account.fromSecp256k1(ownerKey)
  const unsigned = KeyAuthorization.from({
    address: accessKey.address,
    chainId: 4217n,
    expiry: options.expiry,
    type: 'secp256k1',
  })
  const signature = Secp256k1.sign({
    payload: KeyAuthorization.getSignPayload(unsigned),
    privateKey: ownerKey,
  })
  const keyAuthorization = KeyAuthorization.from(unsigned, {
    signature: { signature, type: 'secp256k1' },
  })
  return {
    accessKey: {
      account: owner.address,
      chainId: 4217,
      keyAuthorization: KeyAuthorization.toRpc(keyAuthorization),
    },
  } as unknown as Authorization
}

describe('organization', () => {
  /** The organization that each sign-in names. */
  const organization = 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB'

  /** A token response whose ID token names user_1 and no organization. */
  const tokens = {
    access_token: 'access-token',
    expires_in: 3600,
    id_token: `e30.${Base64.fromString(
      JSON.stringify({ email: 'user@example.com', sub: 'user_1' }),
      { pad: false, url: true },
    )}.signature`,
    refresh_token: 'refresh-token',
  }

  /** Returns an instance whose authorization returns `tokens`, and records each request. */
  const instance = () => {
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
            return Response.json({ tokens, type: 'tokens' })
          })(),
        ),
      redirectUri: 'https://app.example.com/callback',
      url: 'https://id.example.com',
    })
    return { auth, requests }
  }

  test("complete, which completes an emailed code's or a passkey's sign-in, refuses tokens of no organization for a sign-in that named one, and revokes their refresh token", async () => {
    const { auth, requests } = instance()

    const error = await Headless.complete(auth, {
      accessKey: undefined,
      authorize: {} as Parameters<typeof Headless.complete>[1]['authorize'],
      body: {
        result: {
          authorization: { tokens, type: 'tokens' },
          type: 'authorization',
        },
        user: { id: 'user_1' },
      },
      request: { organization },
      sentAt: Date.now(),
    }).catch((error: unknown) => error)

    expect(
      error instanceof Accounts.RequestError && {
        code: error.code,
        reason: error.reason,
        requests,
        signedIn: error.signedIn,
      },
    ).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "reason": "organization_membership_required",
        "requests": [
          "/oauth2/revoke",
        ],
        "signedIn": true,
      }
    `)
  })

  test('authorize refuses tokens of no organization for a sign-in that named one, and revokes their refresh token', async () => {
    const { auth, requests } = instance()

    const error = await Headless.authorize(auth, {
      organization,
      userId: 'user_1',
    }).catch((error: unknown) => error)

    expect(
      error instanceof Accounts.RequestError && {
        code: error.code,
        reason: error.reason,
        requests,
        signedIn: error.signedIn,
      },
    ).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "reason": "organization_membership_required",
        "requests": [
          "/v1/authorize",
          "/oauth2/revoke",
        ],
        "signedIn": true,
      }
    `)
  })
})
