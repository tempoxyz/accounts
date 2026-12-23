/**
 * Tests the error of a refused passkey ceremony, and the lifetime of a headless sign-in's access
 * key: its read from the authorization request, and its record on the authorization that the
 * response returns. Tests which steps of a token exchange the wallet or the passkey signs.
 * @module
 */
import { Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { Authentication } from 'ox/webauthn'
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import { type Config, RequestError } from '../Accounts.js'
import type { Authorization } from './Authorization.js'
import * as Dpop from './Dpop.js'
import * as Headless from './Headless.js'
import { request } from './Request.js'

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

describe('closedStep', () => {
  const closed = new RequestError({
    cause: new Error('The ceremony failed.', {
      cause: new DOMException(
        'The operation was not allowed.',
        'NotAllowedError',
      ),
    }),
    code: 'interaction_required',
    message: 'The credential did not sign.',
    reason: 'webauthn_required',
    status: 0,
  })
  const held = { held: true, verified: 'user-1' }

  test('keeps the refusal if another user replaced the verified user', async () => {
    const same = await Headless.closedStep(closed, { ...held, user: 'user-1' })
    const other = await Headless.closedStep(closed, { ...held, user: 'user-2' })

    expect(same?.name).toMatchInlineSnapshot(`"AbortError"`)
    expect(other).toMatchInlineSnapshot(`undefined`)
  })

  test('allows cancellation with no session but not with an unknown user', async () => {
    const empty = await Headless.closedStep(closed, { ...held, user: null })
    const unknown = await Headless.closedStep(closed, held)

    expect(empty?.name).toMatchInlineSnapshot(`"AbortError"`)
    expect(unknown).toMatchInlineSnapshot(`undefined`)
  })

  test('keeps the refusal when the current user cannot be read', async () => {
    const cancellation = await Headless.closedStep(closed, {
      ...held,
      user: () => Promise.reject(new Error('Session read failed.')),
    })

    expect(cancellation).toMatchInlineSnapshot(`undefined`)
  })

  test('keeps the refusal when the step did not allow the sign-in credential', async () => {
    expect(
      await Headless.closedStep(closed, { ...held, held: false }),
    ).toMatchInlineSnapshot(`undefined`)
  })

  test('keeps a transport abort rather than treating it as a dismissed prompt', async () => {
    expect(
      await Headless.closedStep(
        new DOMException('Aborted', 'AbortError'),
        held,
      ),
    ).toMatchInlineSnapshot(`undefined`)
  })
})

describe('complete', () => {
  test('throws SupersededError for a closed prompt of the passkey step that a change supersedes while the user is read', async () => {
    const credential = 'Y3JlZGVudGlhbC0x'
    const requests: string[] = []
    let signedOut = false
    const auth = {
      clientId: 'example',
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return Promise.resolve(Response.json({}))
      },
      redirectUri: 'https://app.example.com/',
      url: 'https://id.example.com',
    } as Config
    const options = Authentication.serializeOptions(
      Authentication.getOptions({
        challenge: '0x01',
        credentialId: credential,
        rpId: 'example.com',
      }),
    )

    const error = await Headless.complete(auth, {
      accessKey: undefined,
      authorize: request(auth, {}),
      body: {
        result: {
          authorization: { next: { options, type: 'webAuthn' } },
          type: 'authorization',
        },
        user: { id: 'user_1' },
      },
      credential,
      request: {
        // The user closes the prompt of the passkey step.
        getFn: () =>
          Promise.reject(
            new DOMException(
              'The operation was not allowed.',
              'NotAllowedError',
            ),
          ),
      },
      sentAt: Date.now(),
      superseded: () => signedOut,
      // The sign-out completes while the user is read.
      user: () => {
        signedOut = true
        return Promise.resolve(null)
      },
    }).catch((error: Error) => error.name)

    expect({ error, requests }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SupersededError",
        "requests": [],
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

describe('post', () => {
  test('throws SupersededError, and sends no request, for a sign-in that a change supersedes while the proof of the redemption is signed', async () => {
    const key = await Dpop.create()
    const requests: string[] = []
    let signedOut = false
    const auth = {
      clientId: 'example',
      // The sign-out completes once the proof of the redemption starts.
      dpop: {
        ...key,
        get jwk() {
          signedOut = true
          return key.jwk
        },
      },
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return Promise.resolve(Response.json({}))
      },
      redirectUri: 'https://app.example.com/',
      url: 'https://id.example.com',
    } as Config

    const error = await Headless.post(auth, {
      json: request(auth, {}),
      superseded: () => signedOut,
    }).catch((error: Error) => error.name)

    expect({ error, requests }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SupersededError",
        "requests": [],
      }
    `)
  })
})

describe('sign', () => {
  test('throws SupersededError, and shows no prompt, for a sign-in that a change supersedes while the ceremony loads', async () => {
    const prompts: string[] = []
    const requests: string[] = []
    let signedOut = false
    const auth = {
      clientId: 'example',
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(
          `${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`,
        )
        return Promise.resolve(Response.json({}))
      },
      redirectUri: 'https://app.example.com/',
      url: 'https://id.example.com',
    } as Config
    const options = Authentication.serializeOptions(
      Authentication.getOptions({ challenge: '0x01', rpId: 'example.com' }),
    )

    const signing = Headless.sign(auth, {
      getFn: () => {
        prompts.push('prompt')
        return Promise.reject(new Error('The prompt closed.'))
      },
      json: request(auth, {}),
      step: { next: { options, type: 'webAuthn' } },
      superseded: () => signedOut,
    })
    // The sign-out completes once the call waits for the module of the ceremony.
    signedOut = true
    const error = await signing.catch((error: Error) => error.name)

    expect({ error, prompts, requests }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SupersededError",
        "prompts": [],
        "requests": [],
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

describe('signsStep', () => {
  const named = '0x00000000000000000000000000000000000000aa'
  const other = '0x00000000000000000000000000000000000000bb'
  const wallet = '0x00000000000000000000000000000000000000cc'
  const cases = [
    [
      'a wallet step for the named account',
      named,
      'wallet_signature',
      named,
      wallet,
      true,
    ],
    [
      'a passkey step for the named account',
      named,
      'owner_approval',
      named,
      wallet,
      true,
    ],
    [
      'a step that names the account in other letter case',
      '0x00000000000000000000000000000000000000AA',
      'wallet_signature',
      named,
      wallet,
      true,
    ],
    [
      'a wallet step for another account',
      other,
      'wallet_signature',
      named,
      wallet,
      false,
    ],
    [
      'a passkey step for another account',
      other,
      'owner_approval',
      named,
      wallet,
      false,
    ],
    ['an unknown step type', named, 'transfer', named, wallet, false],
    [
      'a malformed step account',
      '0xzz',
      'wallet_signature',
      named,
      wallet,
      false,
    ],
    [
      'a wallet step for the wallet, for a request that names no account',
      wallet,
      'wallet_signature',
      undefined,
      wallet,
      true,
    ],
    [
      'a wallet step for the wallet, for a request that names another account',
      wallet,
      'wallet_signature',
      named,
      wallet,
      false,
    ],
    [
      'a passkey step for the wallet, for a request that names no account',
      wallet,
      'owner_approval',
      undefined,
      wallet,
      false,
    ],
    [
      'an upgrade of the wallet, for a request that names no account',
      wallet,
      'wallet_upgrade',
      undefined,
      wallet,
      true,
    ],
    [
      'an upgrade of the wallet, for a request that names an account',
      wallet,
      'wallet_upgrade',
      named,
      wallet,
      false,
    ],
    [
      'an upgrade of another account',
      other,
      'wallet_upgrade',
      undefined,
      wallet,
      false,
    ],
    [
      'a request without an account or a wallet',
      named,
      'wallet_signature',
      undefined,
      undefined,
      false,
    ],
  ] as const

  for (const [name, account, type, requested, signer, expected] of cases)
    test(`returns ${expected} for ${name}`, () => {
      const result = Headless.signsStep(
        { account, type },
        { account: requested, wallet: signer },
      )

      expect(result).toBe(expected)
    })
})
