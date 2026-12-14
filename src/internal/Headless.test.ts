/**
 * Tests the error of a refused passkey ceremony, and the lifetime of a headless sign-in's access
 * key: its read from the authorization request, and its record on the authorization that the
 * response returns.
 * @module
 */
import { Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import type { Authorization } from './Authorization.js'
import * as Headless from './Headless.js'

const ownerKey =
  '0x0123456789012345678901234567890123456789012345678901234567890123'

const accessKey = Account.fromSecp256k1(
  '0x0123456789012345678901234567890123456789012345678901234567890124',
)

/** The expiry that each request names, in Unix seconds. */
const expiry = 2_000_000_000

describe('closed', () => {
  test('throws an `AbortError` for a prompt that the user closed', () => {
    const error = thrown(
      new DOMException('The operation was not allowed.', 'NotAllowedError'),
    )

    expect(error).toMatchInlineSnapshot(`
      {
        "message": "The user closed the passkey prompt.",
        "name": "AbortError",
        "rethrown": false,
      }
    `)
  })

  test('throws an `AbortError` for a ceremony that Chromium refuses while another prompt of the page is pending', () => {
    const error = thrown(
      new DOMException('A request is already pending.', 'OperationError'),
    )

    expect(error).toMatchInlineSnapshot(`
      {
        "message": "Another passkey prompt is pending on the page. Complete or close it, then try again.",
        "name": "AbortError",
        "rethrown": false,
      }
    `)
  })

  test('throws an `AbortError` for a ceremony that an earlier Chromium refuses while another prompt of the page is pending', () => {
    const error = thrown(
      new DOMException('A request is already pending.', 'InvalidStateError'),
    )

    expect(error).toMatchInlineSnapshot(`
      {
        "message": "Another passkey prompt is pending on the page. Complete or close it, then try again.",
        "name": "AbortError",
        "rethrown": false,
      }
    `)
  })

  test('throws the error of a ceremony whose refusal names no pending request', () => {
    const error = thrown(
      new DOMException(
        'The operation failed for a reason depending on the authenticator.',
        'OperationError',
      ),
    )

    expect(error).toMatchInlineSnapshot(`
      {
        "message": "The ceremony failed.",
        "name": "Error",
        "rethrown": true,
      }
    `)
  })

  test('throws the error of a ceremony whose refusal holds a message that is no string', () => {
    const error = thrown({
      message: Object.create(null),
      name: 'OperationError',
    })

    expect(error).toMatchInlineSnapshot(`
      {
        "message": "The ceremony failed.",
        "name": "Error",
        "rethrown": true,
      }
    `)
  })

  test('throws the error of a ceremony that the authenticator refused for another reason', () => {
    const error = thrown(
      new DOMException(
        'The authenticator was previously registered.',
        'InvalidStateError',
      ),
    )

    expect(error).toMatchInlineSnapshot(`
      {
        "message": "The ceremony failed.",
        "name": "Error",
        "rethrown": true,
      }
    `)
  })
})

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
describe('complete', () => {
  // The ceremony fails before any request, so the instance sends none.
  const cases = [
    {
      expected: 'webauthn_required true',
      held: true,
      name: 'keeps the refusal when another session user arrives during the prompt',
      user: 'changed',
    },
    {
      expected: 'AbortError',
      held: true,
      name: 'reads the matching saved user only after the prompt closes',
      user: 'loaded',
    },
    {
      expected: 'AbortError',
      held: true,
      name: 'throws an `AbortError` for a closed step of the passkey of the sign-in, without a session',
      user: null,
    },
    {
      expected: 'AbortError',
      held: true,
      name: "throws an `AbortError` for a closed step of the passkey of the sign-in, for the session's user",
      user: 'user-1',
    },
    {
      expected: 'webauthn_required true',
      held: true,
      name: "throws `webauthn_required` for a closed step of a sign-in of another user than the session's",
      user: 'user-2',
    },
    {
      expected: 'webauthn_required true',
      held: true,
      name: 'throws `webauthn_required` for a closed step without `user`',
      user: undefined,
    },
    {
      expected: 'webauthn_required true',
      held: false,
      name: "throws `webauthn_required` for a closed step of another passkey than the sign-in's",
      user: null,
    },
  ] as const

  for (const entry of cases)
    test(entry.name, async () => {
      let prompted = false
      const current = async () => {
        if (!prompted)
          throw new Error('Read the session before the prompt closed.')
        return await Promise.resolve(
          entry.user === 'changed' ? 'user-2' : 'user-1',
        )
      }
      const error: { name: string; reason?: string; signedIn?: boolean } =
        await Headless.complete({} as never, {
          accessKey: undefined,
          authorize: {} as never,
          body: {
            result: {
              authorization: {
                next: {
                  options: {
                    publicKey: {
                      allowCredentials: [
                        { id: 'credential-1', type: 'public-key' },
                      ],
                      challenge: '0x00',
                    },
                  } as never,
                  type: 'webAuthn',
                },
              },
              type: 'authorization',
            },
            user: { id: 'user-1' },
          },
          credential: entry.held ? 'credential-1' : 'credential-2',
          request: {
            getFn: () => {
              prompted = true
              return Promise.reject(
                new DOMException(
                  'The operation was not allowed.',
                  'NotAllowedError',
                ),
              )
            },
          },
          sentAt: 0,
          user:
            entry.user === 'changed' || entry.user === 'loaded'
              ? current
              : entry.user,
        }).then(
          () => {
            throw new Error('Expected a refusal.')
          },
          (error: { name: string; reason?: string; signedIn?: boolean }) =>
            error,
        )

      expect(
        error.name === 'AbortError'
          ? error.name
          : [error.reason, error.signedIn].join(' '),
      ).toBe(entry.expected)
    })
})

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

/**
 * Returns the name and message that `Headless.closed` throws for a ceremony error, which ox wraps,
 * and whether it throws that error itself.
 */
function thrown(cause: unknown) {
  const ceremonyError = new Error('The ceremony failed.', { cause })
  try {
    Headless.closed(ceremonyError)
  } catch (error) {
    return {
      message: (error as Error).message,
      name: (error as Error).name,
      rethrown: error === ceremonyError,
    }
  }
}
