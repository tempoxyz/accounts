/**
 * Tests the refusals of `redirect` that need no server: a callback's denial, a forged `state`, a
 * posted token response for a request that asked for a code, a posted refusal, a body without a token response, a token response whose ID token is absent or
 * unreadable, a callback without the app's own access key, a pushed request without a response, and
 * the index read of `start` after its pushed request. Also the result of a redirect for another
 * party's access key, without the access key at the callback, and the lifetime of the app's own
 * access key for a granted and a shortened expiry. Also the completion of `complete` for each configured
 * chain in one store. Also the code exchange's refused client authentication, from a local server.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Address, Base64, P256, PublicKey, Secp256k1 } from 'ox'
import {
  AccountConfig,
  KeyAuthorization,
  SignatureEnvelope,
  TxEnvelopeTempo,
} from 'ox/tempo'
import { Account, Actions } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import { type Config, create, from, RequestError } from '../Accounts.js'
import * as Pending from '../internal/Pending.js'
import * as Request from '../internal/Request.js'
import * as SignIn from '../internal/SignIn.js'
import * as Plugin from '../Plugin.js'
import * as Store from '../Store.js'
import {
  complete,
  createUrl,
  handleCallback,
  handleResult,
  start,
} from './redirect.js'

const pending = Pending.from({
  accessKey: false,
  redirectUri: 'https://app.example.com/',
  responseMode: 'web_message',
  state: 'af0ifjsldkj',
  verifier: 'verifier',
})

/** The limits of each access key that a test requests, since Tempo ID's page refuses one without them. */
const limits = [{ limit: '5', token: 'ousd' }] as const

/**
 * Returns the configuration of an instance on `chain` with `store`, after a switch to `selected`.
 */
async function config(options: {
  chain: number
  resource?: Config['resource']
  selected?: number | undefined
  store: Store.Store
}) {
  let captured: Plugin.Context['config'] | undefined
  const accounts = create({
    chain: options.chain,
    clientId: 'https://app.example.com',
    plugins: [
      Plugin.from({
        actions: (context) => {
          captured = context.config
          return {}
        },
        id: 'capture',
      }),
    ],
    ...(options.resource !== undefined ? { resource: options.resource } : {}),
    store: options.store,
    url: 'https://id.example.com',
  })
  if (options.selected !== undefined)
    await accounts.switchChain({ chainId: options.selected })
  return captured!
}

/** Returns the error that `handleResult` throws for `options`. */
function refusal(options: Omit<handleResult.Options, 'pending'>) {
  try {
    handleResult({ ...options, pending })
  } catch (error) {
    if (error instanceof RequestError)
      return {
        code: error.code,
        field: error.field,
        reason: error.reason,
        signedIn: error.signedIn,
      }
    throw error
  }
  throw new Error('handleResult did not throw.')
}

describe('handleCallback', () => {
  test("throws a callback's denial with status 0, its error_uri, and no field, as the page's callback does", async () => {
    const auth = from({ clientId: 'app', url: 'https://id.example.com' })
    const url = new URL(pending.redirectUri)
    url.search = new URLSearchParams({
      error: 'access_denied',
      error_description: 'The user denied the request.',
      error_uri: 'https://id.example.com/docs/errors#access_denied',
      state: pending.state,
    }).toString()

    const error = await handleCallback(auth, { pending, url }).catch(
      (error: unknown) => error,
    )

    expect(
      error instanceof RequestError && {
        code: error.code,
        field: error.field,
        message: error.message,
        signedIn: error.signedIn,
        status: error.status,
        uri: error.uri,
      },
    ).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "field": undefined,
        "message": "The user denied the request.",
        "signedIn": false,
        "status": 0,
        "uri": "https://id.example.com/docs/errors#access_denied",
      }
    `)
  })

  test('states the fault and the fix for a denial without error_description, as the Cancel of an access key page returns it', async () => {
    const auth = from({ clientId: 'app', url: 'https://id.example.com' })
    const url = (error: string) => {
      const value = new URL(pending.redirectUri)
      value.search = new URLSearchParams({
        error,
        state: pending.state,
      }).toString()
      return value
    }

    const messages = await Promise.all(
      [
        'access_denied',
        'login_required',
        'temporarily_unavailable',
        'constructor',
      ].map(
        async (error) =>
          (
            (await handleCallback(auth, { pending, url: url(error) }).catch(
              (error: unknown) => error,
            )) as Error
          ).message,
      ),
    )

    expect(messages).toMatchInlineSnapshot(`
      [
        "The user denied the request. Start the request again to ask once more.",
        "The browser holds no session. Sign in, then start the request again.",
        "Refused callback: \`temporarily_unavailable\`, without a description. Start the request again.",
        "Refused callback: \`constructor\`, without a description. Start the request again.",
      ]
    `)
  })

  test('throws the denial, and redeems no code, for a registered redirect URI that holds its own code', async () => {
    // Nothing listens at the URL, so a code exchange would reject with no response.
    const auth = from({ clientId: 'app', url: 'http://127.0.0.1:9' })
    const registered = Pending.from({
      ...pending,
      redirectUri: 'https://app.example.com/?code=registered',
    })
    const url = new URL(registered.redirectUri)
    url.searchParams.append('error', 'access_denied')
    url.searchParams.append('state', registered.state)

    const error = await handleCallback(auth, {
      pending: registered,
      url,
    }).catch((error: unknown) => error)

    expect(
      error instanceof RequestError && {
        code: error.code,
        signedIn: error.signedIn,
        status: error.status,
      },
    ).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "signedIn": false,
        "status": 0,
      }
    `)
  })
  test('refuses a relative callback URL as invalid_request, before any request, and quotes none of its code', async () => {
    // Nothing listens at the URL, so a code exchange would reject with no response.
    const auth = from({ clientId: 'app', url: 'http://127.0.0.1:9' })
    const code = 'SplxlOBeZQQYbYS6WxSbIA'
    const url = `/callback?code=${code}&state=${pending.state}`

    const error = (await handleCallback(auth, { pending, url }).then(
      () => undefined,
      (error: unknown) => error,
    )) as Error

    expect({
      code: error instanceof RequestError ? error.code : undefined,
      field: error instanceof RequestError ? error.field : undefined,
      message: error.message,
      name: error.name,
      quoted: [error.message, error.stack, ...Object.values(error)].some(
        (value) => String(value).includes(code),
      ),
      signedIn: error instanceof RequestError ? error.signedIn : undefined,
    }).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "field": "url",
        "message": "Invalid callback URL: it is not a valid absolute URL. Pass the full URL that the authorization server redirected to.",
        "name": "Accounts.RequestError",
        "quoted": false,
        "signedIn": false,
      }
    `)
  })
  test('reports a client assertion that fails before the code exchange as its cause, not as an exchange without a response', async () => {
    // Nothing listens at the URL, so only the client assertion's fault ends the exchange.
    const auth = from({
      clientAssertion: () =>
        Promise.reject(new Error('The signer refused the client assertion.')),
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const url = new URL(pending.redirectUri)
    url.search = new URLSearchParams({
      code: 'code',
      state: pending.state,
    }).toString()

    const error = await handleCallback(auth, { pending, url }).catch(
      (error: unknown) => error,
    )

    expect(
      error instanceof RequestError
        ? {
            cause: String(error.cause),
            code: error.code,
            message: error.message,
            signedIn: error.signedIn,
            status: error.status,
          }
        : String(error),
    ).toMatchInlineSnapshot(`
      {
        "cause": "Error: The signer refused the client assertion.",
        "code": "server_error",
        "message": "The code exchange failed before its request. Check the client assertion and the DPoP key, and sign in again.",
        "signedIn": true,
        "status": 0,
      }
    `)
  })

  test('throws RequestError with status 0 and `signedIn` when the code exchange receives no response', async () => {
    // Nothing listens at the URL, so the exchange rejects with a network error.
    const auth = from({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const url = new URL(pending.redirectUri)
    url.search = new URLSearchParams({
      code: 'code',
      state: pending.state,
    }).toString()

    const error = await handleCallback(auth, { pending, url }).catch(
      (error: unknown) => error,
    )

    expect(
      error instanceof RequestError
        ? {
            code: error.code,
            message: error.message,
            signedIn: error.signedIn,
            status: error.status,
          }
        : String(error),
    ).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "The code exchange received no response. Check the connection, and sign in again.",
        "signedIn": true,
        "status": 0,
      }
    `)
  })

  test('throws RequestError with status 0 and `signedIn` when the code exchange receives no response within its deadline', async () => {
    const requests: string[] = []
    // Tempo ID accepts the code exchange, and never answers it.
    const server = Http.createServer((request) => {
      requests.push(`${request.method} ${request.url}`)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const auth = from({
      clientId: 'https://app.example.com',
      url: `http://127.0.0.1:${port}`,
    })
    const url = new URL(pending.redirectUri)
    url.search = new URLSearchParams({
      code: 'code',
      state: pending.state,
    }).toString()

    const started = Date.now()
    const error = await Promise.race([
      handleCallback(auth, { pending, url }).catch((error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 30_000)),
    ]).finally(() => {
      server.closeAllConnections()
      server.close()
    })
    const elapsed = Date.now() - started

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token",
      ]
    `)
    expect(
      error instanceof RequestError
        ? {
            code: error.code,
            message: error.message,
            signedIn: error.signedIn,
            status: error.status,
          }
        : String(error),
    ).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "The code exchange received no response. Check the connection, and sign in again.",
        "signedIn": true,
        "status": 0,
      }
    `)
    expect(elapsed < 27_000).toMatchInlineSnapshot(`true`)
  }, 35_000)

  test('keeps the details of an expired code when the message names the fix', async () => {
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: 'invalid_grant',
          error_description: 'Code expired.',
          error_uri: 'https://id.example.com/errors/invalid_grant',
          field: 'code',
          meta: { lifetime: 600 },
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const auth = from({ clientId: 'app', url: `http://127.0.0.1:${port}` })
    const url = new URL('xyz.tempo.example.mobile:/callback')
    const signIn = Pending.from({ ...pending, redirectUri: url.href })
    url.search = new URLSearchParams({
      code: 'expired',
      state: signIn.state,
    }).toString()

    const error = await handleCallback(auth, { pending: signIn, url }).catch(
      (error: unknown) => error,
    )
    await new Promise((resolve) => server.close(resolve))

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token",
      ]
    `)
    expect(
      error instanceof RequestError && {
        code: error.code,
        field: error.field,
        message: error.message,
        meta: error.meta,
        reason: error.reason,
        signedIn: error.signedIn,
        status: error.status,
        uri: error.uri,
      },
    ).toMatchInlineSnapshot(`
      {
        "code": "invalid_grant",
        "field": "code",
        "message": "Invalid code: the code is wrong, expired, or already redeemed. Start sign-in again.",
        "meta": {
          "lifetime": 600,
        },
        "reason": undefined,
        "signedIn": true,
        "status": 400,
        "uri": "https://id.example.com/errors/invalid_grant",
      }
    `)
  })

  test('names the fix of a refused client authentication, and keeps the description of a refusal with a reason', async () => {
    const secret = 'client-secret'
    const refusals = [
      {
        error: 'invalid_client',
        error_description: 'invalid client_secret',
        error_uri: 'https://id.example.com/errors/invalid_client',
      },
      {
        error: 'invalid_client',
        error_description: 'The app is not registered.',
        reason: 'invalid_client',
      },
    ]
    const requests: string[] = []
    // Tempo ID refuses the app's client authentication at the code exchange, with each refusal in
    // turn.
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify(refusals[requests.length - 1]))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const auth = from({
      clientId: 'https://app.example.com',
      clientSecret: secret,
      url: `http://127.0.0.1:${port}`,
    })
    const url = new URL(pending.redirectUri)
    url.search = new URLSearchParams({
      code: 'code',
      state: pending.state,
    }).toString()

    const errors: unknown[] = []
    try {
      for (const _ of refusals) {
        const error = await handleCallback(auth, { pending, url }).catch(
          (error: unknown) => error,
        )
        errors.push(
          error instanceof RequestError
            ? {
                cause: error.cause instanceof RequestError,
                code: error.code,
                message: error.message,
                quoted: String(error).includes(secret),
                reason: error.reason,
                signedIn: error.signedIn,
                status: error.status,
                uri: error.uri,
              }
            : String(error),
        )
      }
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token",
        "POST /oauth2/token",
      ]
    `)
    expect(errors).toMatchInlineSnapshot(`
      [
        {
          "cause": true,
          "code": "invalid_client",
          "message": "Refused client authentication: the issuer does not accept the app's \`clientSecret\` or \`clientAssertion\` for its \`clientId\`. Check them, then sign in again.",
          "quoted": false,
          "reason": undefined,
          "signedIn": true,
          "status": 401,
          "uri": "https://id.example.com/errors/invalid_client",
        },
        {
          "cause": false,
          "code": "invalid_client",
          "message": "The app is not registered.",
          "quoted": false,
          "reason": "invalid_client",
          "signedIn": true,
          "status": 401,
          "uri": undefined,
        },
      ]
    `)
  })
  test('reads a success response of the code exchange that holds JSON `null` as a token response without tokens, not as a fault before the request', async () => {
    const requests: string[] = []
    // A proxy in front of Tempo ID answers the code exchange with status 200 and the JSON `null`.
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('null')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const auth = from({
      clientId: 'https://app.example.com',
      url: `http://127.0.0.1:${port}`,
    })
    const url = new URL(pending.redirectUri)
    url.search = new URLSearchParams({
      code: 'code',
      state: pending.state,
    }).toString()

    const error = await (async () => {
      try {
        return await handleCallback(auth, { pending, url })
      } catch (error) {
        return error
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }
    })()

    expect(requests).toMatchInlineSnapshot(`
      [
        "POST /oauth2/token",
      ]
    `)
    expect(
      error instanceof RequestError
        ? {
            code: error.code,
            message: error.message,
            signedIn: error.signedIn,
            status: error.status,
          }
        : String(error),
    ).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "message": "Invalid response: the token response holds no access token or no lifetime. Check the instance's \`url\`, then retry the request.",
        "signedIn": true,
        "status": 200,
      }
    `)
  })

  test('refuses an ID token from another issuer, for another app or past expiry, and revokes its refresh token', async () => {
    const clientId = 'https://app.example.com'
    const now = Math.floor(Date.now() / 1000)
    const claims = [
      { aud: clientId, exp: now + 600, sub: 'user_app' },
      { aud: 'https://other.example.com', exp: now + 600, sub: 'user_other' },
      {
        aud: [clientId, 'https://other.example.com'],
        exp: now + 600,
        sub: 'user_both',
      },
      { aud: clientId, exp: now - 3600, sub: 'user_expired' },
      {
        aud: clientId,
        exp: now + 600,
        iss: 'https://other.example.com',
        sub: 'user_issuer',
      },
    ]
    const requests: string[] = []
    let next = 0
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      if (request.url === '/oauth2/revoke') {
        response.writeHead(200)
        response.end()
        return
      }
      const payload = Base64.fromString(
        JSON.stringify({
          email: 'user@example.com',
          iss: 'https://public.example.com',
          ...claims[next++],
        }),
        { pad: false, url: true },
      )
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          access_token: 'access-token',
          expires_in: 3600,
          id_token: `e30.${payload}.signature`,
          refresh_token: 'refresh-token',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const auth = from({
      clientId,
      issuer: 'https://public.example.com',
      url: `http://127.0.0.1:${port}`,
    })
    const url = new URL(pending.redirectUri)
    url.search = new URLSearchParams({
      code: 'code',
      state: pending.state,
    }).toString()

    const results = await (async () => {
      try {
        const results = []
        for (const _ of claims)
          results.push(
            await handleCallback(auth, {
              pending: { ...pending, clientId },
              url,
            }).then(
              (result) => ({ user: result.user.id }),
              (error: RequestError) => ({
                code: error.code,
                message: error.message,
                signedIn: error.signedIn,
              }),
            ),
          )
        return results
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }
    })()

    expect({ requests, results }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /oauth2/token",
          "POST /oauth2/token",
          "POST /oauth2/revoke",
          "POST /oauth2/token",
          "POST /oauth2/revoke",
          "POST /oauth2/token",
          "POST /oauth2/revoke",
          "POST /oauth2/token",
          "POST /oauth2/revoke",
        ],
        "results": [
          {
            "user": "user_app",
          },
          {
            "code": "server_error",
            "message": "Invalid ID token: the response holds an ID token for another app than the instance's \`clientId\`. Check the \`clientId\`, then sign in again.",
            "signedIn": true,
          },
          {
            "code": "server_error",
            "message": "Invalid ID token: the response holds an ID token for another app than the instance's \`clientId\`. Check the \`clientId\`, then sign in again.",
            "signedIn": true,
          },
          {
            "code": "server_error",
            "message": "Expired ID token: the response holds an ID token whose \`exp\` has passed. Check the device clock, then sign in again.",
            "signedIn": true,
          },
          {
            "code": "server_error",
            "message": "Invalid ID token: the issuer differs from the expected origin. Check the \`issuer\` and \`url\` settings.",
            "signedIn": true,
          },
        ],
      }
    `)
  })
})

describe('handleCallback with `claim`', () => {
  /** The passkey that the claim hands the account to. */
  const passkey = '0x3333333333333333333333333333333333333333' as const

  /**
   * Starts a server in place of Tempo ID that answers the code exchange with the pending claim of
   * `pending.claim` until a valid signature of its digest lands, as Tempo ID's claim does, and
   * returns its requests.
   */
  async function serve(options: {
    /**
     * `ignore` answers each code exchange with tokens that name no account, as a Tempo ID that
     * ignores the claim does. `other` names another account after the claim lands. `refuse`
     * refuses the exchange after the claim lands. `stall` never
     * answers the claim's submission. Absent, the server answers as Tempo ID does.
     */
    mode?: 'ignore' | 'other' | 'refuse' | 'stall' | undefined
    /** Runs as the claim's submission arrives, before the server answers it. */
    onClaim?: (() => void) | undefined
    /** The redirect's state, whose claim the transaction hands to the passkey. */
    pending: () =>
      | Pending.Addressed
      | Pending.Pending
      | Pending.WithoutAccessKey
  }) {
    const { mode } = options
    const requests: string[] = []
    let landed = false
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () =>
        answer({
          body: Buffer.concat(chunks).toString(),
          response,
          url: request.url,
        }),
      )
    })

    /** Answers a request at its URL with its body, as Tempo ID does. */
    function answer(incoming: {
      body: string
      response: Http.ServerResponse
      url: string | undefined
    }) {
      const { body, response } = incoming
      const request = { url: incoming.url }
      const claim = options.pending().claim!
      const send = (status: number, value: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(value))
      }
      // The claim's transaction: the root account's upgrade in place to the passkey alone, whose
      // fee the sponsor pays.
      const envelope = TxEnvelopeTempo.from({
        calls: [
          Actions.accounts.upgrade.call({
            owners: [{ owner: passkey, weight: 1 }],
            threshold: 1,
          }),
        ],
        chainId: claim.chain,
        feePayerSignature: null,
        gas: 1_000_000n,
        maxFeePerGas: 20_000_000_000n,
        maxPriorityFeePerGas: 0n,
        nonce: 0n,
        validBefore: Math.floor(Date.now() / 1000) + 270,
      })
      const digest = TxEnvelopeTempo.getSignPayload(envelope)
      if (request.url === '/v1/account/claim' && mode === 'stall') return
      if (request.url === '/v1/account/claim') {
        options.onClaim?.()
        const { id, signature } = JSON.parse(body) as {
          id: string
          signature: `0x${string}`
        }
        const valid = SignatureEnvelope.verify(
          SignatureEnvelope.from(signature),
          { address: claim.account, payload: digest },
        )
        if (id !== 'claim_1' || !valid)
          return send(400, {
            error: 'invalid_request',
            reason: 'invalid_signature',
          })
        landed = true
        return send(200, {
          access_key: null,
          account: claim.account,
          chain_id: claim.chain,
          transaction_hash: `0x${'ab'.repeat(32)}`,
        })
      }
      if (landed && mode === 'refuse')
        return send(400, {
          error: 'invalid_grant',
          error_description: 'The code is invalid.',
        })
      if (!landed && mode !== 'ignore')
        return send(400, {
          claim: {
            digest,
            expires_at: Math.floor(Date.now() / 1000) + 600,
            id: 'claim_1',
            transaction: TxEnvelopeTempo.serialize(envelope),
          },
          error: 'invalid_request',
          reason: 'claim_pending',
        })
      const claims = Base64.fromString(
        JSON.stringify({
          aud: 'https://app.example.com',
          email: 'user@example.com',
          exp: Math.floor(Date.now() / 1000) + 600,
          iss: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          sub: 'user_1',
        }),
        { pad: false, url: true },
      )
      return send(200, {
        access_token: 'access-token',
        ...(mode === 'ignore'
          ? {}
          : {
              account:
                mode === 'other'
                  ? '0x4444444444444444444444444444444444444444'
                  : claim.account,
            }),
        expires_in: 3600,
        id_token: `e30.${claims}.signature`,
        refresh_token: 'refresh-token',
      })
    }
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    return {
      close: () => {
        server.closeAllConnections()
        return new Promise((resolve) => server.close(resolve))
      },
      requests,
      url: `http://127.0.0.1:${port}`,
    }
  }

  /**
   * Starts a claim of a new P256 root account against `serve` in `mode`, and redeems its callback
   * with `options`. Resolves with the redemption's outcome and the server's requests.
   */
  async function redeem(
    mode: 'ignore' | 'other' | 'refuse' | 'stall' | undefined,
    options: {
      onClaim?: (() => void) | undefined
      signal?: AbortSignal | undefined
    } = {},
  ) {
    const key = Account.fromP256(P256.randomPrivateKey())
    let started: Awaited<ReturnType<typeof createUrl>> | undefined
    const server = await serve({
      mode,
      onClaim: options.onClaim,
      pending: () => started!.pending,
    })
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: server.url,
    })

    try {
      started = await createUrl(auth, {
        claim: key,
        redirectUri: 'https://app.example.com/',
      })
      const url = new URL('https://app.example.com/')
      url.search = new URLSearchParams({
        code: 'code',
        state: started.pending.state,
      }).toString()
      const outcome = await handleCallback(auth, {
        claim: key,
        pending: started.pending,
        signal: options.signal,
        url,
      }).then(
        (authorization) => ({ user: authorization.user.id }),
        (error: RequestError) => ({
          account: error.meta?.account === key.address,
          message: error.message.replaceAll(key.address, '<account>'),
          reason: error.reason,
          signedIn: error.signedIn,
          transactionHash: error.meta?.transactionHash,
        }),
      )
      return { outcome, requests: server.requests }
    } finally {
      await server.close()
    }
  }

  test("signs the pending claim of the code exchange with the root account's P256 key, submits it, and redeems the code again", async () => {
    const key = Account.fromP256(P256.randomPrivateKey())
    let started: Awaited<ReturnType<typeof createUrl>> | undefined
    const server = await serve({ pending: () => started!.pending })
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: server.url,
    })

    try {
      started = await createUrl(auth, {
        claim: key,
        redirectUri: 'https://app.example.com/',
      })
      const parameters = new URL(started.url).searchParams
      const sent = JSON.parse(Base64.toString(parameters.get('claim')!))
      const url = new URL('https://app.example.com/')
      url.search = new URLSearchParams({
        code: 'code',
        state: started.pending.state,
      }).toString()
      const authorization = await handleCallback(auth, {
        claim: key,
        pending: started.pending,
        url,
      })

      expect({
        accessKey: 'accessKey' in authorization,
        keyAuthorization: parameters.has('key_authorization'),
        key: sent.key.type,
        publicKey:
          sent.key.public_key ===
          PublicKey.toHex(PublicKey.fromHex(key.publicKey)),
        root: sent.config === undefined && sent.account === key.address,
        user: authorization.user.id,
      }).toMatchInlineSnapshot(`
        {
          "accessKey": false,
          "key": "p256",
          "keyAuthorization": false,
          "publicKey": true,
          "root": true,
          "user": "user_1",
        }
      `)
      expect(server.requests).toMatchInlineSnapshot(`
        [
          "POST /oauth2/token",
          "POST /v1/account/claim",
          "POST /oauth2/token",
        ]
      `)
    } finally {
      await server.close()
    }
  })

  test('refuses tokens that name no claimed account, as a Tempo ID that ignores the claim issues, and submits no signature', async () => {
    const { outcome, requests } = await redeem('ignore')

    expect({ outcome, requests }).toMatchInlineSnapshot(`
      {
        "outcome": {
          "account": false,
          "message": "Invalid account: the response to a claim names no account, or another account than the claimed one. Start the claim again.",
          "reason": undefined,
          "signedIn": true,
          "transactionHash": undefined,
        },
        "requests": [
          "POST /oauth2/token",
          "POST /oauth2/revoke",
        ],
      }
    `)
  })

  test('signs and submits no claim after an abort of `signal`, and rejects with its reason', async () => {
    const controller = new AbortController()
    controller.abort(new Error('Stopped.'))

    const { outcome, requests } = await redeem(undefined, {
      signal: controller.signal,
    })

    expect({ outcome, requests }).toMatchInlineSnapshot(`
      {
        "outcome": {
          "account": false,
          "message": "Stopped.",
          "reason": undefined,
          "signedIn": undefined,
          "transactionHash": undefined,
        },
        "requests": [
          "POST /oauth2/token",
        ],
      }
    `)
  })

  test('waits for the response of a claim submission that an abort of `signal` follows, and redeems the code of the claim that Tempo ID accepted', async () => {
    const controller = new AbortController()

    const { outcome, requests } = await redeem(undefined, {
      onClaim: () => controller.abort(new Error('Stopped.')),
      signal: controller.signal,
    })

    expect({ outcome, requests }).toMatchInlineSnapshot(`
      {
        "outcome": {
          "user": "user_1",
        },
        "requests": [
          "POST /oauth2/token",
          "POST /v1/account/claim",
          "POST /oauth2/token",
        ],
      }
    `)
  })

  test('names the account and the transaction of a claim that landed, when the tokens of the next code exchange name another account', async () => {
    const { outcome, requests } = await redeem('other')

    expect({ outcome, requests }).toMatchInlineSnapshot(`
      {
        "outcome": {
          "account": true,
          "message": "The claim handed the account <account> to the user's passkey in transaction 0xabababababababababababababababababababababababababababababababab, but the sign-in failed: Invalid account: the response to a claim names no account, or another account than the claimed one. Start the claim again.",
          "reason": undefined,
          "signedIn": true,
          "transactionHash": "0xabababababababababababababababababababababababababababababababab",
        },
        "requests": [
          "POST /oauth2/token",
          "POST /v1/account/claim",
          "POST /oauth2/token",
          "POST /oauth2/revoke",
        ],
      }
    `)
  })

  test('names the account and the transaction of a claim that landed, when the next code exchange fails', async () => {
    const { outcome, requests } = await redeem('refuse')

    expect({ outcome, requests }).toMatchInlineSnapshot(`
      {
        "outcome": {
          "account": true,
          "message": "The claim handed the account <account> to the user's passkey in transaction 0xabababababababababababababababababababababababababababababababab, but the sign-in failed: Invalid code: the code is wrong, expired, or already redeemed. Start sign-in again.",
          "reason": undefined,
          "signedIn": true,
          "transactionHash": "0xabababababababababababababababababababababababababababababababab",
        },
        "requests": [
          "POST /oauth2/token",
          "POST /v1/account/claim",
          "POST /oauth2/token",
        ],
      }
    `)
  })

  test('throws `server_error` with status 0 for a claim submission without a response, once its deadline passes', async () => {
    const { outcome, requests } = await redeem('stall')

    expect({ outcome, requests }).toMatchInlineSnapshot(`
      {
        "outcome": {
          "account": false,
          "message": "The claim received no response in time. The claim can still land. Check the connection, and sign in again.",
          "reason": undefined,
          "signedIn": true,
          "transactionHash": undefined,
        },
        "requests": [
          "POST /oauth2/token",
          "POST /v1/account/claim",
        ],
      }
    `)
  }, 40_000)

  test('refuses `challenge` beside `claim` before any request, and offers no guest with a claim', async () => {
    const key = Account.fromP256(P256.randomPrivateKey())
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      guest: true,
      url: 'http://127.0.0.1:9',
    })

    const challenged = await createUrl(auth, {
      challenge: 'Sign in to Example',
      claim: key,
      redirectUri: 'https://app.example.com/',
    }).catch((error: RequestError) => ({
      message: error.message,
      reason: error.reason,
    }))
    const claimed = await createUrl(auth, {
      claim: key,
      redirectUri: 'https://app.example.com/',
    })
    const unclaimed = await createUrl(auth, {
      redirectUri: 'https://app.example.com/',
    })

    expect({
      challenged,
      guest: [
        new URL(claimed.url).searchParams.get('guest'),
        new URL(unclaimed.url).searchParams.get('guest'),
      ],
    }).toMatchInlineSnapshot(`
      {
        "challenged": {
          "message": "Conflicting options: a claim takes no \`challenge\`, since the claimed account signs nothing before the claim lands. Remove \`challenge\`, or remove \`claim\`.",
          "reason": "invalid_claim",
        },
        "guest": [
          null,
          "offer",
        ],
      }
    `)
  })

  test('submits no signature without the claimed account, and throws `invalid_claim`', async () => {
    const key = Account.fromP256(P256.randomPrivateKey())
    let started: Awaited<ReturnType<typeof createUrl>> | undefined
    const server = await serve({ pending: () => started!.pending })
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: server.url,
    })

    try {
      started = await createUrl(auth, {
        claim: key,
        redirectUri: 'https://app.example.com/',
      })
      const url = new URL('https://app.example.com/')
      url.search = new URLSearchParams({
        code: 'code',
        state: started.pending.state,
      }).toString()
      const error = (await handleCallback(auth, {
        claim: Account.fromP256(P256.randomPrivateKey()),
        pending: started.pending,
        url,
      }).catch((error: unknown) => error)) as RequestError

      expect({ reason: error.reason, signedIn: error.signedIn })
        .toMatchInlineSnapshot(`
        {
          "reason": "invalid_claim",
          "signedIn": true,
        }
      `)
      expect(server.requests).toMatchInlineSnapshot(`
        [
          "POST /oauth2/token",
        ]
      `)
    } finally {
      await server.close()
    }
  })
})

describe('handleResult', () => {
  test('refuses a token response for a request that asked for a code, and completes one in the web message mode', async () => {
    const auth = from({
      clientId: 'app',
      issuer: 'https://public.example.com',
      url: 'https://id.example.com',
    })
    const claims = Base64.fromString(
      JSON.stringify({
        aud: auth.clientId,
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: auth.issuer,
        sub: 'user_1',
      }),
      {
        pad: false,
        url: true,
      },
    )
    const authorization = {
      access_token: 'access-token',
      expires_in: 3600,
      id_token: `e30.${claims}.signature`,
      refresh_token: 'refresh-token',
    }
    const [code, posted] = await Promise.all([
      Request.authorizeUrl(auth, {
        display: 'popup',
        redirectUri: 'https://app.example.com/',
      }),
      Request.authorizeUrl(auth, {
        display: 'popup',
        redirectUri: 'https://app.example.com/',
        responseMode: 'web_message',
      }),
    ])

    expect(code.pending.issuer).toMatchInlineSnapshot(
      `"https://id.example.com"`,
    )
    const refused = (() => {
      try {
        handleResult({
          authorization,
          pending: code.pending,
          state: code.pending.state,
        })
        return undefined
      } catch (error) {
        if (!(error instanceof RequestError)) throw error
        return {
          code: error.code,
          field: error.field,
          signedIn: error.signedIn,
        }
      }
    })()
    const completed = handleResult({
      authorization,
      pending: posted.pending,
      state: posted.pending.state,
    })

    expect(refused).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "field": "response_mode",
        "signedIn": false,
      }
    `)
    expect(completed.refreshToken).toMatchInlineSnapshot(`"refresh-token"`)
  })

  test('refuses a forged state, before the user is signed in', () => {
    expect(refusal({ authorization: { access_token: 'a' }, state: 'forged' }))
      .toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "field": "state",
        "reason": undefined,
        "signedIn": false,
      }
    `)
  })

  test('keeps a posted refusal, with its reason, as a refusal after the sign-in', () => {
    expect(
      refusal({
        authorization: {
          error: 'invalid_request',
          error_description: 'Too many token requests.',
          reason: 'rate_limited',
        },
        state: pending.state,
      }),
    ).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "field": undefined,
        "reason": "rate_limited",
        "signedIn": true,
      }
    `)
  })

  test('refuses a body without a token response, as a refusal after the sign-in', () => {
    expect(
      refusal({ authorization: { access_token: 'a' }, state: pending.state }),
    ).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "field": undefined,
        "reason": undefined,
        "signedIn": true,
      }
    `)
  })

  test('refuses a token response without an ID token, as a refusal after the sign-in', () => {
    expect(
      refusal({
        authorization: { access_token: 'a', expires_in: 3600 },
        state: pending.state,
      }),
    ).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "field": undefined,
        "reason": undefined,
        "signedIn": true,
      }
    `)
  })

  test('refuses a token response whose ID token names no user, as a refusal after the sign-in', () => {
    expect(
      refusal({
        authorization: {
          access_token: 'a',
          expires_in: 3600,
          id_token: 'header.!.signature',
        },
        state: pending.state,
      }),
    ).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "field": undefined,
        "reason": undefined,
        "signedIn": true,
      }
    `)
  })
})

describe("handleResult with the app's own access key", () => {
  test('throws the missing signer of a callback without `accessKey` as it is, which is no refusal of the token response', async () => {
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: 'https://id.example.com',
    })
    const owner = Secp256k1.randomPrivateKey()
    const own = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
    const expiry = Math.floor(Date.now() / 1000) + 3600
    const authorization = KeyAuthorization.from({
      address: own.address,
      chainId: 42431n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const started = await createUrl(auth, {
      accessKey: { account: own, expiry, limits },
      redirectUri: 'https://app.example.com/',
    })

    const error = (() => {
      try {
        return handleResult({
          authorization: {
            access_token: 'access-token',
            account: Address.fromPublicKey(
              Secp256k1.getPublicKey({ privateKey: owner }),
            ),
            expires_in: 3600,
            id_token: 'e30.e30.signature',
            key_authorization: KeyAuthorization.toRpc(
              KeyAuthorization.from(authorization, { signature }),
            ),
          },
          pending: { ...started.pending, responseMode: 'web_message' },
          state: started.pending.state,
        })
      } catch (error) {
        return error
      }
    })()

    expect(
      error instanceof Error && {
        message: error.message,
        name: error.name,
        request: error instanceof RequestError,
      },
    ).toMatchInlineSnapshot(`
      {
        "message": "The access key has no signer here. Pass the \`signer\` that the app supplied, or sign where the app holds the private key.",
        "name": "AccessKey.SignerRequiredError",
        "request": false,
      }
    `)
  })

  test("throws the key type error of a configurable account's authorization as it is, which is no refusal of the token response", async () => {
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: 'https://id.example.com',
    })
    const owner = Secp256k1.randomPrivateKey()
    const account = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: owner }),
    )
    const own = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
    const config = AccountConfig.from({
      owners: [{ owner: account, weight: 1 }],
      threshold: 1,
    })
    const address = AccountConfig.getAddress(config)
    const authorization = KeyAuthorization.from({
      address,
      chainId: 42431n,
      type: 'configurable',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const started = await createUrl(auth, {
      accessKey: { account: own, limits },
      redirectUri: 'https://app.example.com/',
    })

    const error = (() => {
      try {
        return handleResult({
          accessKey: { account: own },
          authorization: {
            access_token: 'access-token',
            account,
            expires_in: 3600,
            id_token: 'e30.e30.signature',
            key_authorization: KeyAuthorization.toRpc(
              KeyAuthorization.from(authorization, {
                signature: {
                  account: address,
                  config,
                  signatures: [{ signature, type: 'secp256k1' }],
                  type: 'configurable',
                },
              }),
            ),
          },
          pending: { ...started.pending, responseMode: 'web_message' },
          state: started.pending.state,
        })
      } catch (error) {
        return error
      }
    })()

    expect(
      error instanceof Error && {
        message: error.message,
        name: error.name,
        request: error instanceof RequestError,
      },
    ).toMatchInlineSnapshot(`
      {
        "message": "The authorization is for a configurable account, not an access key. Sign in again for an access key.",
        "name": "AccessKey.KeyTypeError",
        "request": false,
      }
    `)
  })

  test('keeps the lifetime of the request for the expiry that the request named', async () => {
    const { lifetime, pending } = await granted({ shortenBy: 0 })

    expect({ lifetime, recorded: pending.lifetime?.seconds })
      .toMatchInlineSnapshot(`
      {
        "lifetime": 3600,
        "recorded": 3600,
      }
    `)
  })

  test('counts the lifetime from the granted expiry when Tempo ID shortens the request', async () => {
    const { lifetime } = await granted({ shortenBy: 1800 })

    // The granted expiry is 1800 seconds earlier, and the response arrives in the same second.
    expect(lifetime! <= 1800 && lifetime! >= 1799).toMatchInlineSnapshot(`true`)
  })
})

/**
 * Starts a redirect for the app's own access key of one hour, and returns the lifetime of the
 * result's access key, for a grant `shortenBy` seconds before the requested expiry.
 */
async function granted(options: granted.Options) {
  const auth = from({
    chain: 42431,
    clientId: 'https://app.example.com',
    url: 'https://id.example.com',
  })
  const owner = Secp256k1.randomPrivateKey()
  const own = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
  const started = await createUrl(auth, {
    accessKey: { account: own, expiry: '1h', limits },
    redirectUri: 'https://app.example.com/',
  })
  const authorization = KeyAuthorization.from({
    address: own.address,
    chainId: 42431n,
    expiry: started.pending.lifetime!.expiry - options.shortenBy,
    type: 'secp256k1',
  })
  const signature = Secp256k1.sign({
    payload: KeyAuthorization.getSignPayload(authorization),
    privateKey: owner,
  })
  const claims = Base64.fromString(
    JSON.stringify({
      aud: auth.clientId,
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: auth.url,
      sub: 'user_1',
    }),
    { pad: false, url: true },
  )

  const result = handleResult({
    accessKey: { account: own },
    authorization: {
      access_token: 'access-token',
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      expires_in: 3600,
      id_token: `e30.${claims}.signature`,
      key_authorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
    },
    pending: { ...started.pending, responseMode: 'web_message' },
    state: started.pending.state,
  })

  return {
    lifetime: SignIn.toSession(result).accessKey?.lifetime,
    pending: started.pending,
  }
}

declare namespace granted {
  type Options = {
    /** The seconds that Tempo ID takes off the requested expiry. */
    shortenBy: number
  }
}

describe('handleResult with an addressed access key', () => {
  test("returns the addressed authorization of another party's access key, without `accessKey` at the callback", async () => {
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: 'https://id.example.com',
    })
    const owner = Secp256k1.randomPrivateKey()
    const account = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: owner }),
    )
    const address = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )
    const expiry = Math.floor(Date.now() / 1000) + 3600
    const authorization = KeyAuthorization.from({
      address,
      chainId: 42431n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const claims = Base64.fromString(
      JSON.stringify({
        aud: auth.clientId,
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: auth.url,
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )
    const started = await createUrl(auth, {
      accessKey: { address, expiry, limits },
      redirectUri: 'https://app.example.com/',
    })

    const result = handleResult({
      authorization: {
        access_token: 'access-token',
        account,
        expires_in: 3600,
        id_token: `e30.${claims}.signature`,
        key_authorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
      },
      pending: { ...started.pending, responseMode: 'web_message' },
      state: started.pending.state,
    })

    expect(started.pending.accessKey).toMatchInlineSnapshot(`"address"`)
    expect({
      account: Address.isEqual(result.accessKey.account, account),
      address: Address.isEqual(
        KeyAuthorization.fromRpc(result.accessKey.keyAuthorization).address,
        address,
      ),
      signer: 'signer' in result,
      user: result.user,
    }).toMatchInlineSnapshot(`
      {
        "account": true,
        "address": true,
        "signer": false,
        "user": {
          "email": "user@example.com",
          "id": "user_1",
        },
      }
    `)
  })

  test('returns the addressed authorization for a pending that an earlier release kept, which names `accessKey` as `key`', async () => {
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: 'https://id.example.com',
    })
    const owner = Secp256k1.randomPrivateKey()
    const address = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )
    const expiry = Math.floor(Date.now() / 1000) + 3600
    const authorization = KeyAuthorization.from({
      address,
      chainId: 42431n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const claims = Base64.fromString(
      JSON.stringify({
        aud: auth.clientId,
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: auth.url,
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )
    const started = await createUrl(auth, {
      accessKey: { address, expiry, limits },
      redirectUri: 'https://app.example.com/',
    })
    const { accessKey, ...rest } = started.pending
    const earlier = {
      ...rest,
      key: accessKey,
      responseMode: 'web_message',
    } as never as typeof started.pending

    const result = handleResult({
      authorization: {
        access_token: 'access-token',
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        expires_in: 3600,
        id_token: `e30.${claims}.signature`,
        key_authorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
      },
      pending: earlier,
      state: earlier.state,
    })

    expect({
      names: Object.keys(result).sort(),
    }).toMatchInlineSnapshot(`
      {
        "names": [
          "accessKey",
          "accessToken",
          "expiresAt",
          "idToken",
          "receivedAt",
          "refreshToken",
          "user",
        ],
      }
    `)
  })
})

describe('handleResult with an addressed access key and a challenge', () => {
  test("returns the challenge's signature, and refuses a response without one", async () => {
    const auth = from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: 'https://id.example.com',
    })
    const owner = Secp256k1.randomPrivateKey()
    const account = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: owner }),
    )
    const address = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )
    const expiry = Math.floor(Date.now() / 1000) + 3600
    const authorization = KeyAuthorization.from({
      address,
      chainId: 42431n,
      expiry,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const claims = Base64.fromString(
      JSON.stringify({
        aud: auth.clientId,
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: auth.url,
        sub: 'user_1',
      }),
      { pad: false, url: true },
    )
    const started = await createUrl(auth, {
      accessKey: { address, expiry, limits },
      challenge: 'Sign in to app.example.com',
      redirectUri: 'https://app.example.com/',
    })
    const body = {
      access_token: 'access-token',
      account,
      expires_in: 3600,
      id_token: `e30.${claims}.signature`,
      key_authorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
    }

    const signed = handleResult({
      authorization: { ...body, challenge_signature: '0xabcd' },
      pending: { ...started.pending, responseMode: 'web_message' },
      state: started.pending.state,
    })
    const unsigned = (() => {
      try {
        handleResult({
          authorization: body,
          pending: { ...started.pending, responseMode: 'web_message' },
          state: started.pending.state,
        })
        return undefined
      } catch (error) {
        return error instanceof RequestError ? error.code : error
      }
    })()

    expect(signed.challengeSignature).toMatchInlineSnapshot(`"0xabcd"`)
    expect(unsigned).toMatchInlineSnapshot(`"server_error"`)
  })
})

describe('handleCallback.ReturnType', () => {
  test('includes the addressed authorization for a pending that may be an addressed redirect', () => {
    // `createUrl` with an `accessKey` of either kind returns such a `pending`.
    type Result = handleCallback.ReturnType<
      Pending.Addressed | Pending.Pending | Pending.WithoutAccessKey
    >

    // A result with `accessKey` may be an addressed authorization, so its type promises no `signer`.
    const optional: ['signer'] extends [
      keyof Extract<Result, { accessKey: unknown }>,
    ]
      ? false
      : true = true

    expect(optional).toBe(true)
  })
})

describe('complete', () => {
  test('keeps the completion of each configured chain apart in one store, also on the same selected chain, and completes each instance once', async () => {
    const store = Store.memory()
    // The owner started the redirect on its configured chain, and another tab selected the chain on
    // which the other instance is configured.
    const owner = await config({ chain: 4217, selected: 42431, store })
    const other = await config({ chain: 42431, store })

    // Outside a page, each completion rejects without a request, and stays the instance's completion.
    const completions = [other, owner, owner].map((auth) => complete(auth))
    await Promise.allSettled(completions)

    expect({
      apart: completions[0] !== completions[1],
      once: completions[1] === completions[2],
    }).toMatchInlineSnapshot(`
      {
        "apart": true,
        "once": true,
      }
    `)
  })

  test('keeps the completion of each configured resource apart in one store, and completes instances with the same resources once', async () => {
    const store = Store.memory()
    const none = await config({ chain: 42431, store })
    const a = await config({
      chain: 42431,
      resource: 'https://mcp-a.example/mcp',
      store,
    })
    const ab = await config({
      chain: 42431,
      resource: ['https://mcp-a.example/mcp', 'https://mcp-b.example/mcp'],
      store,
    })
    const ba = await config({
      chain: 42431,
      resource: ['https://mcp-b.example/mcp', 'https://mcp-a.example/mcp'],
      store,
    })

    const completions = [none, a, ab, ba].map((auth) => complete(auth))
    await Promise.allSettled(completions)

    expect({
      apartAB: completions[1] !== completions[2],
      apartNoneA: completions[0] !== completions[1],
      sameReordered: completions[2] === completions[3],
    }).toMatchInlineSnapshot(`
      {
        "apartAB": true,
        "apartNoneA": true,
        "sameReordered": true,
      }
    `)
  })
})

describe('createUrl', () => {
  test('throws RequestError with status 0 when the pushed request receives no response', async () => {
    // Nothing listens at the URL, so the push rejects with a network error.
    const auth = from({
      clientId: 'https://app.example.com',
      par: true,
      url: 'http://127.0.0.1:9',
    })

    const error = await createUrl(auth, {
      redirectUri: 'https://app.example.com/',
    }).catch((error: unknown) => error)

    expect(
      error instanceof RequestError
        ? { code: error.code, signedIn: error.signedIn, status: error.status }
        : String(error),
    ).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "signedIn": false,
        "status": 0,
      }
    `)
  })

  test('refuses an access key without bounds before any navigation, with the reason that the callback of Tempo ID omits', async () => {
    const auth = from({
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })

    const results = await Promise.all(
      [
        { expiry: '1d', limits, scopes: 'any' },
        { expiry: '1d' },
        { expiry: false, limits },
      ].map((accessKey) =>
        createUrl(auth, {
          accessKey: accessKey as createUrl.Options['accessKey'],
          redirectUri: 'https://app.example.com/',
        }).then(
          () => 'navigates',
          (error: unknown) =>
            error instanceof RequestError
              ? `${error.code} ${error.reason} ${error.field} ${error.status}`
              : String(error),
        ),
      ),
    )

    expect(results).toMatchInlineSnapshot(`
      [
        "invalid_authorization_details missing_permissions accessKey.scopes 0",
        "invalid_authorization_details missing_permissions accessKey.limits 0",
        "invalid_authorization_details invalid_expiry accessKey.expiry 0",
      ]
    `)
  })
})

describe('start', () => {
  test('reads the index of pending redirects only after the pushed request, so a failed push reads nothing', async () => {
    const calls: string[] = []
    const memory = Store.memory()
    const store = Store.from({
      async getItem(key) {
        calls.push(`getItem ${key}`)
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value, options) => memory.setItem(key, value, options),
    })
    // Nothing listens at the URL, so the push rejects with a network error.
    const auth = from({
      clientId: 'https://app.example.com',
      par: true,
      redirectUri: 'https://app.example.com/',
      store,
      url: 'http://127.0.0.1:9',
    })

    await start(auth).catch(() => undefined)

    // The index rewrite holds a lock that every tab's start waits for, so it starts only once the
    // push returned.
    expect(calls).toMatchInlineSnapshot(`[]`)
  })

  test('refuses a store that only the page holds, before any request, so the user never signs in for a redirect that no return completes', async () => {
    const store = Store.memory()
    // Nothing listens at the URL, so a pushed request would reject with no response.
    const auth = from({
      clientId: 'https://app.example.com',
      par: true,
      redirectUri: 'https://app.example.com/',
      store,
      url: 'http://127.0.0.1:9',
    })

    const error = await start(auth).catch((error: unknown) => error)

    expect(
      error instanceof RequestError
        ? {
            code: error.code,
            field: error.field,
            message: error.message,
            status: error.status,
          }
        : String(error),
    ).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "field": "store",
        "message": "Invalid store: it holds its values only in this page, and the redirect leaves the page. Keep the state in a store that persists across page loads, such as the default.",
        "status": 0,
      }
    `)
    expect(await store.getItem('tempo-id:redirects')).toMatchInlineSnapshot(
      `undefined`,
    )
  })

  test('refuses an instance without a redirect URI outside a page before its store in memory', async () => {
    const auth = from({
      clientId: 'https://app.example.com',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await start(auth).catch((error: unknown) => error)

    expect(
      error instanceof Error ? error.name : String(error),
    ).toMatchInlineSnapshot(`"Accounts.RedirectUriRequiredError"`)
  })

  test('keeps the index rows of two starts that overlap in one page', async () => {
    // A store that persists across page loads, such as IndexedDB, holds the index, so it sets no
    // `local`.
    const store = Store.from({ ...Store.memory(), local: false })
    const auth = from({
      clientId: 'https://app.example.com',
      redirectUri: 'https://app.example.com/',
      store,
      url: 'https://id.example.com',
    })

    // Outside a page, each start rejects at the navigation, after its writes.
    await Promise.all([
      start(auth).catch(() => undefined),
      start(auth).catch(() => undefined),
    ])

    const index = (await store.getItem(
      'tempo-id:redirects',
    )) as readonly unknown[]
    expect(index.length).toMatchInlineSnapshot(`2`)
  })
})

describe('organization', () => {
  /** The organization that each sign-in names. */
  const organization = 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB'

  /** Returns an unsigned ID token of user_1 with `claims`. */
  const idToken = (claims: Record<string, unknown> = {}) =>
    `e30.${Base64.fromString(
      JSON.stringify({ email: 'user@example.com', sub: 'user_1', ...claims }),
      { pad: false, url: true },
    )}.signature`

  test('createUrl records the organization in the pending state', async () => {
    const auth = from({
      clientId: 'https://app.example.com',
      url: 'https://id.example.com',
    })

    const { pending: started } = await createUrl(auth, {
      organization,
      redirectUri: pending.redirectUri,
    })

    expect(started.organization).toBe(organization)
  })

  test("handleResult, which completes the dialog's sign-in in the web message mode, refuses tokens of no organization for a request that named one", () => {
    const error = (() => {
      try {
        handleResult({
          authorization: {
            access_token: 'access-token',
            expires_in: 3600,
            id_token: idToken(),
          },
          pending: { ...pending, organization },
          state: pending.state,
        })
      } catch (error) {
        return error
      }
      return undefined
    })()

    expect(
      error instanceof RequestError && {
        code: error.code,
        reason: error.reason,
        signedIn: error.signedIn,
      },
    ).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "reason": "organization_membership_required",
        "signedIn": true,
      }
    `)
  })
})

describe('silent refusal marking', () => {
  const auth = from({
    clientId: 'https://app.example.com',
    redirectUri: 'https://app.example.com/',
    url: 'https://id.example.com',
  })

  test('marks login_required as a silent refusal only for a prompt=none redirect', async () => {
    const interactive = await createUrl(auth)
    const interactiveError = await handleCallback(auth, {
      pending: interactive.pending,
      url: `https://app.example.com/?error=login_required&state=${interactive.pending.state}`,
    }).catch((error: unknown) => error)

    const silent = await createUrl(auth, { prompt: 'none' })
    const silentError = await handleCallback(auth, {
      pending: silent.pending,
      url: `https://app.example.com/?error=login_required&state=${silent.pending.state}`,
    }).catch((error: unknown) => error)

    const { silent: _, ...legacyPending } = interactive.pending
    const legacyError = await handleCallback(auth, {
      pending: legacyPending,
      url: `https://app.example.com/?error=login_required&state=${legacyPending.state}`,
    }).catch((error: unknown) => error)

    const silentDenied = await handleCallback(auth, {
      pending: silent.pending,
      url: `https://app.example.com/?error=access_denied&state=${silent.pending.state}`,
    }).catch((error: unknown) => error)

    expect({
      interactive: SignIn.silentRefusal(interactiveError),
      legacy: SignIn.silentRefusal(legacyError),
      silent: SignIn.silentRefusal(silentError),
      silentDenied: SignIn.silentRefusal(silentDenied),
    }).toMatchInlineSnapshot(`
      {
        "interactive": false,
        "legacy": true,
        "silent": true,
        "silentDenied": false,
      }
    `)
  })
})
