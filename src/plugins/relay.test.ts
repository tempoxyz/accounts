/**
 * Runs the `relay` plugin's route without a server: the access token check before each relay, and
 * `authorize`, batches, a DPoP proof behind a proxy and its repeat, and a resource's tokens. The issuer's key set comes through the instance's `fetch`, and nothing listens at the
 * Tempo API's URL, so a request that passes the check receives the route's 503. The test of the
 * API's rate limit listens there itself.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Consumers from 'node:stream/consumers'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { Base64, Bytes, Hash, Secp256k1 } from 'ox'
import { KeyAuthorization, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { createClient, custom, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { tempo } from 'viem/chains'
import { Account, Relay } from 'viem/tempo'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as AccessToken from '../AccessToken.js'
import * as Accounts from '../Accounts.js'
import * as Api from '../internal/Api.js'
import * as Dpop from '../internal/Dpop.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { device } from './device.js'
import { relay } from './relay.js'
import { viem } from './viem.js'

describe('relay', () => {
  test('refuses a request without an access token with 401, before the Tempo API', async () => {
    const accounts = instance(await issuer())

    const response = await accounts.relay.fetch(request())

    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Invalid access token: the request carries no valid access token of the app. Sign in again.",
        "reason": "invalid_token",
        "status": 401,
      }
    `)
  })

  test("refuses another app's access token with 401", async () => {
    const keys = await issuer()
    const accounts = instance(keys)

    const response = await accounts.relay.fetch(
      request({
        token: await keys.sign({ clientId: 'https://other.example' }),
      }),
    )

    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Invalid access token: the request carries no valid access token of the app. Sign in again.",
        "reason": "invalid_token",
        "status": 401,
      }
    `)
  })

  test('relays a request with a valid access token after `authorize` accepts it', async () => {
    const keys = await issuer()
    const users: string[] = []
    const accounts = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })

    const response = await accounts.relay.fetch(
      request({ token: await keys.sign() }),
    )

    expect(users).toMatchInlineSnapshot(`
      [
        "user_1",
      ]
    `)
    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Sponsor unavailable: the request to the Tempo API failed. Retry later.",
        "reason": "temporarily_unavailable",
        "status": 503,
      }
    `)
  })

  test('returns the response of `authorize` that refuses the caller', async () => {
    const keys = await issuer()
    const accounts = instance(keys, {
      authorize: () => Response.json({ error: 'slow_down' }, { status: 429 }),
    })

    const response = await accounts.relay.fetch(
      request({ token: await keys.sign() }),
    )

    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "reason": "slow_down",
        "status": 429,
      }
    `)
  })

  test('refuses an access token with a body that reads as a token refusal without the challenge, as a page at another origin reads it', async () => {
    const keys = await issuer()
    const accounts = instance(keys)

    const response = await accounts.relay.fetch(
      request({
        token: await keys.sign({ clientId: 'https://other.example' }),
      }),
    )
    // A page reads only the safelisted headers of a cross-origin response that exposes no other.
    const cors = new Response(response.body, {
      headers: { 'content-type': response.headers.get('content-type')! },
      status: response.status,
    })

    expect(await Api.refusesToken(cors)).toMatchInlineSnapshot(`true`)
  })

  test("returns 503 when the issuer's key set cannot be fetched", async () => {
    const keys = await issuer()
    const accounts = instance({
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    })

    const response = await accounts.relay.fetch(
      request({ token: await keys.sign() }),
    )

    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Relay unavailable: the access token cannot be verified. Retry later.",
        "reason": "temporarily_unavailable",
        "status": 503,
      }
    `)
  })

  test('relays a request without an access token with `verify: false`', async () => {
    const accounts = instance(await issuer(), { verify: false })

    const response = await accounts.relay.fetch(request())

    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Sponsor unavailable: the request to the Tempo API failed. Retry later.",
        "reason": "temporarily_unavailable",
        "status": 503,
      }
    `)
  })

  test("forwards the Tempo API's `Retry-After`, so Viem sends a rate-limited fill again when the limit ends", async () => {
    const statuses: number[] = []
    let ends: number | undefined
    // The API refuses each request until two seconds after the first.
    const server = Http.createServer((_, response) => {
      ends ??= performance.now() + 2_000
      const left = ends - performance.now()
      const status = left > 0 ? 429 : 200
      statuses.push(status)
      response.writeHead(status, {
        'content-type': 'application/json',
        ...(left > 0 ? { 'retry-after': String(Math.ceil(left / 1_000)) } : {}),
        'x-request-id': 'request_1',
      })
      response.end(
        JSON.stringify(
          left > 0
            ? { error: { code: 'rate_limit_exceeded' } }
            : { id: 1, jsonrpc: '2.0', result: { sponsored: true } },
        ),
      )
    })
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const accounts = Accounts.create({
      chain: 'testnet',
      clientId: 'https://app.example',
      plugins: [
        relay({
          apiKey: 'test',
          apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          verify: false,
        }),
      ],
      url,
    })
    const headers: Record<string, string>[] = []
    const client = createClient({
      transport: http('https://app.example/api/relay', {
        async fetchFn(input, init) {
          const response = await accounts.relay.fetch(new Request(input, init))
          headers.push(Object.fromEntries(response.headers))
          return response
        },
      }),
    })

    const result = await client
      .request({ method: 'eth_fillTransaction', params: [{}] } as never)
      .catch((error: Error) => error.name)

    expect({ headers, result, statuses }).toMatchInlineSnapshot(`
      {
        "headers": [
          {
            "content-type": "application/json",
            "retry-after": "2",
          },
          {
            "content-type": "application/json",
          },
        ],
        "result": {
          "sponsored": true,
        },
        "statuses": [
          429,
          200,
        ],
      }
    `)
  })

  test('returns 503 with temporarily_unavailable for the error page of a gateway in front of the Tempo API, so Viem shows the fault in place of a parser error', async () => {
    const accounts = await forwarding((_, response) =>
      response
        .writeHead(502, {
          'content-type': 'text/html; label=json',
          'retry-after': '3600',
        })
        .end('<html><title>502 Bad Gateway</title></html>'),
    )
    const client = createClient({
      transport: http('https://app.example/api/relay', {
        fetchFn: (input, init) =>
          accounts.relay.fetch(new Request(input, init)),
        retryCount: 0,
      }),
    })

    const details = await client
      .request({ method: 'eth_fillTransaction', params: [{}] } as never)
      .catch((error: { details?: string }) => error.details)
    const response = await accounts.relay.fetch(request())

    expect(details).toMatchInlineSnapshot(
      `"Sponsor unavailable: the API at \`apiUrl\` answered 502 with no JSON. Retry later, or set \`apiUrl\` to the URL that serves the API itself."`,
    )
    expect(response.headers.get('retry-after')).toMatchInlineSnapshot(`null`)
    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Sponsor unavailable: the API at \`apiUrl\` answered 502 with no JSON. Retry later, or set \`apiUrl\` to the URL that serves the API itself.",
        "reason": "temporarily_unavailable",
        "status": 503,
      }
    `)
  })

  test('returns 503 for an endless body without JSON of the Tempo API, and reads no more than 1 MiB of it', async () => {
    let closed = false
    const accounts = await forwarding((_, response) => {
      const chunk = ' '.repeat(64 * 1024)
      const write = () => {
        while (!response.destroyed && response.write(chunk));
      }
      response.on('close', () => (closed = true)).on('drain', write)
      response.writeHead(200, { 'content-type': 'text/plain' })
      write()
    })

    const response = await accounts.relay.fetch(request())

    expect(response.status).toMatchInlineSnapshot(`503`)
    await expect.poll(() => closed).toBe(true)
  })

  test('keeps the status of a 4xx of the Tempo API without JSON, and the wait of a 429', async () => {
    const statuses = [429, 403]
    const accounts = await forwarding((_, response) =>
      response
        .writeHead(statuses.shift()!, {
          'content-type': 'text/plain',
          'retry-after': '30',
        })
        .end('Refused'),
    )

    const limited = await accounts.relay.fetch(request())
    const refused = await accounts.relay.fetch(request())

    expect(limited.headers.get('retry-after')).toMatchInlineSnapshot(`"30"`)
    expect(refused.headers.get('retry-after')).toMatchInlineSnapshot(`null`)
    expect(await summary(limited)).toMatchInlineSnapshot(`
      {
        "message": "Too many requests: the API at \`apiUrl\` answered 429 with no JSON. Retry later.",
        "reason": "rate_limited",
        "status": 429,
      }
    `)
    expect(await summary(refused)).toMatchInlineSnapshot(`
      {
        "message": "Sponsor refused the request: the API at \`apiUrl\` answered 403 with no JSON. Set \`apiUrl\` to the URL that serves the API itself, or allow the request at the gateway in front of it.",
        "reason": "unexpected",
        "status": 403,
      }
    `)
  })

  test('returns 503 for an error page of a gateway that names the content type of JSON', async () => {
    const accounts = await forwarding((_, response) =>
      response
        .writeHead(502, { 'content-type': 'application/json' })
        .end('<html></html>'),
    )

    const response = await accounts.relay.fetch(request())

    expect((await summary(response)).reason).toMatchInlineSnapshot(
      `"temporarily_unavailable"`,
    )
    expect(response.status).toMatchInlineSnapshot(`503`)
  })

  test('forwards a JSON response of the Tempo API above 1 MiB without a content type', async () => {
    const result = `0x${'0'.repeat(1_024 * 1_024)}`
    const accounts = await forwarding((_, response) =>
      response
        .writeHead(200)
        .end(`\n${JSON.stringify({ id: 1, jsonrpc: '2.0', result })}`),
    )

    const response = await accounts.relay.fetch(request())
    const body = (await response.json()) as { result: string }

    expect(response.status).toMatchInlineSnapshot(`200`)
    expect(body.result === result).toMatchInlineSnapshot(`true`)
  })

  test.each(['', '<html>'])(
    'ends the request to a Tempo API that stops sending after %j, once the caller leaves',
    async (start) => {
      const sent = Promise.withResolvers<void>()
      let closed = false
      const accounts = await forwarding((_, response) => {
        response.on('close', () => (closed = true))
        response.writeHead(502, { 'content-type': 'text/html' })
        response.flushHeaders()
        if (start) response.write(start)
        sent.resolve()
      })
      const controller = new AbortController()

      const pending = accounts.relay.fetch(
        new Request(request(), { signal: controller.signal }),
      )
      await sent.promise
      controller.abort()

      expect((await pending).status).toMatchInlineSnapshot(`503`)
      await expect.poll(() => closed).toBe(true)
    },
  )

  test('ends the request to a Tempo API that never answers once the caller leaves, except a request that can broadcast a transaction', async () => {
    const closed: string[] = []
    const held = new Map<string, Http.ServerResponse>()
    // The API reads each request and sends no header, as a stalled network does.
    const accounts = await forwarding((request, response) => {
      // A listener returns no promise. A read that fails leaves `held` short, which fails the test.
      void Consumers.json(request).then((body) => {
        const { method } = body as { method: string }
        response.on('close', () => closed.push(method))
        held.set(method, response)
      })
    })
    const controller = new AbortController()
    const send = (
      method: string,
      body = JSON.stringify({ id: 1, jsonrpc: '2.0', method, params: [] }),
    ) =>
      accounts.relay.fetch(
        new Request('https://app.example/api/relay', {
          body,
          method: 'POST',
          signal: controller.signal,
        }),
      )

    const fill = send('eth_fillTransaction')
    const sign = send('eth_signRawTransaction')
    const broadcast = send('eth_sendRawTransactionSync')
    // The route reads the method of no body above 64 KiB, so such a request continues.
    const large = send(
      'account_getConfig',
      JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'account_getConfig',
        params: ['0x'.padEnd(64 * 1_024, '0')],
      }),
    )
    await expect.poll(() => held.size).toBe(4)
    controller.abort()
    await expect.poll(() => closed.length).toBe(2)
    const ended = closed.toSorted()
    held.get('eth_sendRawTransactionSync')!.writeHead(204).end()
    held.get('account_getConfig')!.writeHead(204).end()

    expect({
      ended,
      statuses: (await Promise.all([fill, sign, broadcast, large])).map(
        (response) => response.status,
      ),
    }).toMatchInlineSnapshot(`
      {
        "ended": [
          "eth_fillTransaction",
          "eth_signRawTransaction",
        ],
        "statuses": [
          503,
          503,
          204,
          204,
        ],
      }
    `)
  })

  test('forwards a JSON response of the Tempo API without a content type, and a 204', async () => {
    const bodies = ['{"id":1,"jsonrpc":"2.0","result":"0x1"}', undefined]
    const accounts = await forwarding((_, response) => {
      const body = bodies.shift()
      response.writeHead(body ? 200 : 204).end(body)
    })

    const first = await accounts.relay.fetch(request())
    const second = await accounts.relay.fetch(request())

    expect(first.headers.get('content-type')).toMatchInlineSnapshot(
      `"application/json"`,
    )
    expect(await first.json()).toMatchInlineSnapshot(`
      {
        "id": 1,
        "jsonrpc": "2.0",
        "result": "0x1",
      }
    `)
    expect(second.status).toMatchInlineSnapshot(`204`)
  })

  test('passes the instance through when extending the default viem plugin, so a payment above the access key limit is sent with `device`', async () => {
    const root = Account.fromSecp256k1(generatePrivateKey())
    const privateKey = generatePrivateKey()
    const key = Account.fromSecp256k1(privateKey, { access: root })
    const token = '0x20c0000000000000000000000000000000000000' as const
    const signed = await root.signKeyAuthorization(
      { accessKeyAddress: key.accessKeyAddress, keyType: key.keyType },
      {
        chainId: 1337n,
        expiry: Math.floor(Date.now() / 1000) + 3_600,
        limits: [{ limit: 1_000_000n, token }],
      },
    )
    const accessKey = {
      account: root.address,
      chainId: 1337,
      keyAuthorization: KeyAuthorization.toRpc(signed),
      privateKey,
      type: 'secp256k1' as const,
    }
    const cases = {
      'device(), relay()': [
        device({ onCode: () => {} }),
        relay({ apiKey: 'test', verify: false }),
      ],
      'device(), viem(), relay()': [
        device({ onCode: () => {} }),
        viem(),
        relay({ apiKey: 'test', verify: false }),
      ],
      'relay()': [relay({ apiKey: 'test', verify: false })],
    } as const

    const entries = await Promise.all(
      Object.entries(cases).map(async ([name, plugins]) => {
        const store = Store.memory()
        await store.setItem(
          'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",1337]',
          {
            state: {
              session: Session.from({
                accessKey,
                accessToken: 'access-token',
                expiresAt: Date.now() + 60 * 60 * 1000,
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          },
        )
        const accounts = Accounts.create({
          chain: 1337,
          clientId: 'cli:acme-example',
          plugins,
          store,
          url: 'http://127.0.0.1:9',
        })
        await accounts.session.get()

        const error = await accounts
          .pay({
            amount: '20',
            to: '0x0000000000000000000000000000000000000001',
            token,
          })
          .then(
            () => undefined,
            (caught: Error) => caught,
          )
        return [name, error?.name] as const
      }),
    )

    // Outside a page, `pay` rejects locally with `PageRequiredError` when `device` is not wired
    // into the default `viem` plugin, and sends the transfer (failing on the unreachable node)
    // once `extend` registers `device`.
    expect(Object.fromEntries(entries)).toMatchInlineSnapshot(`
      {
        "device(), relay()": "ContractFunctionExecutionError",
        "device(), viem(), relay()": "ContractFunctionExecutionError",
        "relay()": "Actions.account.PageRequiredError",
      }
    `)
  })
})

describe('relay fee payer', () => {
  test('throws for `account` with `plugins`, which states no order of the fee payer', () => {
    const account = privateKeyToAccount(generatePrivateKey())

    const create = () =>
      // @ts-expect-error The options type refuses `account` with `plugins`.
      relay({ account, plugins: [Relay.autoSwap()] })

    expect(create).toThrowErrorMatchingInlineSnapshot(
      `[Error: Invalid options: \`account\` and \`plugins\` are both set, which states no order of the fee payer among the plugins. Remove \`account\`, and pass \`Relay.feePayer({ account })\` in \`plugins\`, after each plugin that refuses a request.]`,
    )
  })

  test('throws for `apiKey` with `plugins`, which the Tempo API mode never runs', () => {
    const options = { apiKey: 'test', plugins: [Relay.autoSwap()] }

    const create = () =>
      // @ts-expect-error The options type refuses `apiKey` with `plugins`.
      relay(options)

    expect(create).toThrowErrorMatchingInlineSnapshot(
      `[Error: Invalid options: \`apiKey\` and \`plugins\` are both set, and a route with \`apiKey\` runs no plugin. Remove \`apiKey\` for a route that runs \`plugins\`, or remove \`plugins\`.]`,
    )
  })

  test('signs a prepared fill with `account`', async () => {
    const keys = await issuer()
    const fees = feePayer()
    const accounts = sponsor(keys, { account: fees.account })

    const response = await accounts.relay.fetch(
      rpc(await keys.sign(), 'eth_fillTransaction', prepared()),
    )

    expect(response.status).toMatchInlineSnapshot(`200`)
    expect(fees.signed.length).toMatchInlineSnapshot(`1`)
  })

  test('answers a preflight without a chain definition or an access token', async () => {
    const accounts = sponsor(await issuer(), { chainId: 999999, plugins: [] })

    const response = await accounts.relay.fetch(
      new Request(url, { method: 'OPTIONS' }),
    )

    expect(response.status).toMatchInlineSnapshot(`405`)
    expect(response.headers.get('allow')).toMatchInlineSnapshot(`"POST"`)
  })

  test('refuses a raw transaction on another supported chain before the fee payer signs', async () => {
    const keys = await issuer()
    const fees = feePayer()
    const accounts = sponsor(keys, { account: fees.account })

    const response = await accounts.relay.fetch(
      rpc(await keys.sign(), 'eth_signRawTransaction', raw(tempo.id)),
    )

    expect(await failure(response)).toMatchInlineSnapshot(`
      {
        "code": -32602,
        "message": "Conflicting chain ids.",
      }
    `)
    expect(fees.signed.length).toMatchInlineSnapshot(`0`)
  })

  test('rejects with the fix for a `chainId` that the `viem` plugin does not define, and signs nothing', async () => {
    const keys = await issuer()
    const fees = feePayer()
    const accounts = sponsor(keys, { account: fees.account, chainId: 999999 })

    const result = await accounts.relay
      .fetch(rpc(await keys.sign(), 'eth_fillTransaction', prepared()))
      .then(failure, (error: Error) => error.message)

    expect(result).toMatchInlineSnapshot(
      `"Invalid chain: 999999 is not a chain of the viem plugin. Return its definition as \`chain\`."`,
    )
    expect(fees.signed.length).toMatchInlineSnapshot(`0`)
  })

  test('sends a prepared fill to a plugin before `Relay.feePayer`, which then signs nothing', async () => {
    const keys = await issuer()
    const fees = feePayer()
    const policy = refusal()
    const accounts = sponsor(keys, {
      plugins: [policy.plugin, Relay.feePayer({ account: fees.account })],
    })

    const response = await accounts.relay.fetch(
      rpc(await keys.sign(), 'eth_fillTransaction', prepared()),
    )

    expect(policy.methods).toMatchInlineSnapshot(`
      [
        "eth_fillTransaction",
      ]
    `)
    expect(await failure(response)).toMatchInlineSnapshot(`
      {
        "code": -32603,
        "message": "Internal error",
      }
    `)
    expect(fees.signed).toMatchInlineSnapshot(`[]`)
  })

  test('sends a raw transaction to a plugin before `Relay.feePayer`, which then signs nothing', async () => {
    const keys = await issuer()
    const fees = feePayer()
    const policy = refusal()
    const accounts = sponsor(keys, {
      plugins: [policy.plugin, Relay.feePayer({ account: fees.account })],
    })

    const response = await accounts.relay.fetch(
      rpc(
        await keys.sign(),
        'eth_signRawTransaction',
        raw(accounts.config.chainId),
      ),
    )

    expect(policy.methods).toMatchInlineSnapshot(`
      [
        "eth_signRawTransaction",
      ]
    `)
    expect(await failure(response)).toMatchInlineSnapshot(`
      {
        "code": -32603,
        "message": "Internal error",
      }
    `)
    expect(fees.signed).toMatchInlineSnapshot(`[]`)
  })
})

describe('relay guard', () => {
  test('refuses a JSON-RPC batch with 400, before `authorize`', async () => {
    const keys = await issuer()
    const users: string[] = []
    const accounts = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })

    const response = await accounts.relay.fetch(
      request({ batch: true, token: await keys.sign() }),
    )

    expect(users).toMatchInlineSnapshot(`[]`)
    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Invalid request: the route relays one JSON-RPC request at a time. Send each request alone.",
        "reason": "invalid_request",
        "status": 400,
      }
    `)
  })

  test('refuses a JSON-RPC batch behind byte order marks with 400, before `authorize`', async () => {
    const keys = await issuer()
    const users: string[] = []
    const accounts = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })
    const token = await keys.sign()
    // A runtime's body readers remove one mark, or more, so each count is a different body to them.
    const bodies = [1, 2, 3, 4].map(
      (marks) => `${'\uFEFF'.repeat(marks)}[{"id":1,"jsonrpc":"2.0"}]`,
    )

    const statuses: number[] = []
    for (const body of bodies) {
      const response = await accounts.relay.fetch(
        new Request(request({ token }), { body, method: 'POST' }),
      )
      statuses.push(response.status)
    }

    expect(users).toMatchInlineSnapshot(`[]`)
    expect(statuses).toMatchInlineSnapshot(`
      [
        400,
        400,
        400,
        400,
      ]
    `)
  })

  test('refuses a body that is not one JSON object with 400, before `authorize`', async () => {
    const keys = await issuer()
    const users: string[] = []
    const accounts = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })
    const token = await keys.sign()

    const responses: Response[] = []
    for (const body of ['', 'not json', 'null', '"text"', '\uFEFF\uFEFF{}'])
      responses.push(
        await accounts.relay.fetch(
          new Request(request({ token }), { body, method: 'POST' }),
        ),
      )

    expect(users).toMatchInlineSnapshot(`[]`)
    expect(responses.map((response) => response.status)).toMatchInlineSnapshot(`
      [
        400,
        400,
        400,
        400,
        400,
      ]
    `)
    expect(await summary(responses[0]!)).toMatchInlineSnapshot(`
      {
        "message": "Invalid request: the body is not one JSON object. Send one JSON-RPC request as a JSON object.",
        "reason": "invalid_request",
        "status": 400,
      }
    `)
  })

  test('answers a method outside those of `withRelay` with -32601, before `authorize` and the relay', async () => {
    const keys = await issuer()
    const users: string[] = []
    const api = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })
    const policy = refusal()
    const self = sponsor(keys, { plugins: [policy.plugin] })
    const token = await keys.sign()

    const responses: unknown[] = []
    for (const accounts of [api, self])
      for (const method of ['eth_getLogs', 'debug_traceBlockByNumber']) {
        const response = await accounts.relay.fetch(rpc(token, method, {}))
        responses.push({
          ...(await failure(response)),
          status: response.status,
        })
      }

    expect(users).toMatchInlineSnapshot(`[]`)
    expect(policy.methods).toMatchInlineSnapshot(`[]`)
    expect(responses).toMatchInlineSnapshot(`
      [
        {
          "code": -32601,
          "message": "Method not found: the route relays only the methods of a page's relay transport. Send other methods to the chain's RPC endpoint.",
          "status": 200,
        },
        {
          "code": -32601,
          "message": "Method not found: the route relays only the methods of a page's relay transport. Send other methods to the chain's RPC endpoint.",
          "status": 200,
        },
        {
          "code": -32601,
          "message": "Method not found: the route relays only the methods of a page's relay transport. Send other methods to the chain's RPC endpoint.",
          "status": 200,
        },
        {
          "code": -32601,
          "message": "Method not found: the route relays only the methods of a page's relay transport. Send other methods to the chain's RPC endpoint.",
          "status": 200,
        },
      ]
    `)
  })

  test('answers a notification of a method outside those of `withRelay` with 204, and a request without a method string with -32600, before `authorize` and the relay', async () => {
    const keys = await issuer()
    const users: string[] = []
    const api = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })
    const token = await keys.sign()
    const request = (body: unknown) =>
      new Request('https://app.example/api/relay', {
        body: JSON.stringify(body),
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        method: 'POST',
      })

    const responses: unknown[] = []
    for (const body of [
      { jsonrpc: '2.0', method: 'eth_getLogs', params: [] },
      { id: 1, jsonrpc: '2.0', params: [] },
      { id: 2, jsonrpc: '2.0', method: 1 },
    ]) {
      const response = await api.relay.fetch(request(body))
      responses.push(`${response.status} ${await response.text()}`)
    }

    expect(users).toMatchInlineSnapshot(`[]`)
    expect(responses).toMatchInlineSnapshot(`
      [
        "204 ",
        "200 {"error":{"code":-32600,"message":"Invalid request: the request names no method. Send a JSON-RPC request with a \`method\` string."},"id":null,"jsonrpc":"2.0"}",
        "200 {"error":{"code":-32600,"message":"Invalid request: the request names no method. Send a JSON-RPC request with a \`method\` string."},"id":null,"jsonrpc":"2.0"}",
      ]
    `)
  })

  test('gives `authorize` the JSON object of the body, as the route relays it', async () => {
    const keys = await issuer()
    const bodies: string[] = []
    const accounts = instance(keys, {
      authorize: async (options) => {
        bodies.push(await options.request.text())
      },
    })

    const response = await accounts.relay.fetch(
      new Request(request({ token: await keys.sign() }), {
        body: '\uFEFF { "method": "eth_call", "id": 1, "jsonrpc": "2.0", "method": "eth_fillTransaction" }',
        method: 'POST',
      }),
    )

    expect(bodies).toMatchInlineSnapshot(`
      [
        "{"method":"eth_fillTransaction","id":1,"jsonrpc":"2.0"}",
      ]
    `)
    expect((await summary(response)).status).toMatchInlineSnapshot(`503`)
  })

  test('refuses a body that middleware read and unlocked', async () => {
    const accounts = instance(await issuer(), { verify: false })
    const base = request()
    const reader = base.body!.getReader()
    await reader.read()
    reader.releaseLock()

    const response = await accounts.relay.fetch(base)

    expect(response.status).toMatchInlineSnapshot(`400`)
  })

  for (const verify of [false, true])
    test(`refuses a body that middleware read in Tempo API mode with verify: ${verify}`, async () => {
      const keys = await issuer()
      const accounts = instance(keys, { verify })
      const base = request({ token: await keys.sign() })
      await base.json()

      const response = await accounts.relay.fetch(base)

      expect(await summary(response)).toMatchInlineSnapshot(`
        {
          "message": "Invalid request: the body could not be read. Send the complete request again.",
          "reason": "invalid_request",
          "status": 400,
        }
      `)
    })

  for (const verify of [false, true])
    test(`refuses an interrupted body with 400 in Tempo API mode with verify: ${verify}`, async () => {
      const keys = await issuer()
      const accounts = instance(keys, { verify })
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError('Connection reset'))
        },
      })
      const base = request({ token: await keys.sign() })

      const response = await accounts.relay.fetch(
        new Request(base, { body, duplex: 'half' } as RequestInit),
      )

      expect(await summary(response)).toMatchInlineSnapshot(`
        {
          "message": "Invalid request: the body could not be read. Send the complete request again.",
          "reason": "invalid_request",
          "status": 400,
        }
      `)
    })

  test('returns a JSON-RPC parse error for an interrupted body in Viem mode without verification', async () => {
    const accounts = Accounts.create({
      chain: 'testnet',
      clientId: 'https://app.example',
      plugins: [relay({ plugins: [], verify: false })],
      url,
    })
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError('Connection reset'))
      },
    })

    const response = await accounts.relay.fetch(
      new Request(request(), { body, duplex: 'half' } as RequestInit),
    )

    expect({ error: await failure(response), status: response.status })
      .toMatchInlineSnapshot(`
      {
        "error": {
          "code": -32700,
          "message": "Parse error",
        },
        "status": 200,
      }
    `)
  })

  test('refuses a body above 1 MiB with 413, before `authorize`, and reads no more of it', async () => {
    const keys = await issuer()
    const users: string[] = []
    const accounts = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })
    const body = large()

    const response = await accounts.relay.fetch(
      new Request(request({ token: await keys.sign() }), body.init),
    )

    expect(users).toMatchInlineSnapshot(`[]`)
    expect(body.read()).toMatchInlineSnapshot(`17`)
    expect(await summary(response)).toMatchInlineSnapshot(`
      {
        "message": "Request too large: the body exceeds 1 MiB. Send a smaller request.",
        "reason": "body_too_large",
        "status": 413,
      }
    `)
  })

  test('refuses a declared body size above 1 MiB with 413, and reads none of the body', async () => {
    const keys = await issuer()
    const accounts = instance(keys)
    const body = large()
    const base = request({ token: await keys.sign() })
    base.headers.set('content-length', String(1024 * 1024 + 1))

    const response = await accounts.relay.fetch(new Request(base, body.init))

    expect(body.read()).toMatchInlineSnapshot(`0`)
    expect((await summary(response)).status).toMatchInlineSnapshot(`413`)
  })

  test('refuses a body above 1 MiB with 413 in the Tempo API mode with `verify: false`', async () => {
    const accounts = instance(await issuer(), { verify: false })
    const body = large()

    const response = await accounts.relay.fetch(
      new Request(request(), body.init),
    )

    expect(body.read()).toMatchInlineSnapshot(`17`)
    expect((await summary(response)).status).toMatchInlineSnapshot(`413`)
  })

  test('refuses a body above 1 MiB with 413 in the Viem relay mode, before `authorize`', async () => {
    const keys = await issuer()
    const users: string[] = []
    const accounts = Accounts.create({
      chain: 'testnet',
      clientId: 'https://app.example',
      fetch: keys.fetch,
      plugins: [
        relay({
          authorize: (options) => {
            users.push(options.token.userId)
          },
          plugins: [],
        }),
      ],
      url,
    })
    const body = large()

    const response = await accounts.relay.fetch(
      new Request(request({ token: await keys.sign() }), body.init),
    )

    expect(users).toMatchInlineSnapshot(`[]`)
    expect(body.read()).toMatchInlineSnapshot(`17`)
    expect((await summary(response)).status).toMatchInlineSnapshot(`413`)
  })

  test('refuses a body above 1 MiB with 413 while a clone of the request holds its body', async () => {
    const keys = await issuer()
    const accounts = instance(keys)
    const declared = request({ token: await keys.sign() })
    declared.headers.set('content-length', String(1024 * 1024 + 1))
    // A cancel of one branch of a cloned body settles only once the other branch ends.
    const originals = [
      new Request(declared, large().init),
      new Request(request({ token: await keys.sign() }), large().init),
    ]

    const responses: Response[] = []
    for (const original of originals)
      responses.push(await accounts.relay.fetch(original.clone()))

    expect(responses.map((response) => response.status)).toMatchInlineSnapshot(`
      [
        413,
        413,
      ]
    `)
  })

  test('refuses a body whose encoding exceeds 1 MiB with 413, before `authorize`', async () => {
    const keys = await issuer()
    const users: string[] = []
    const accounts = instance(keys, {
      authorize: (options) => {
        users.push(options.token.userId)
      },
    })
    // The route writes each `1e20` of 4 bytes as 21 digits, so 0.3 MiB of them encode to 1.3 MiB.
    const body = `{"a":[${Array.from({ length: 60_000 }, () => '1e20').join(',')}]}`

    const response = await accounts.relay.fetch(
      new Request(request({ token: await keys.sign() }), {
        body,
        method: 'POST',
      }),
    )

    expect(users).toMatchInlineSnapshot(`[]`)
    expect((await summary(response)).status).toMatchInlineSnapshot(`413`)
  })

  // The depth that `JSON.stringify` encodes differs by runtime, and the test needs a body that it
  // refuses.
  test.skipIf(nested().encodes)(
    'refuses a body that nests too deep to encode with 400, before `authorize`',
    async () => {
      const keys = await issuer()
      const users: string[] = []
      const accounts = instance(keys, {
        authorize: (options) => {
          users.push(options.token.userId)
        },
      })

      const response = await accounts.relay.fetch(
        new Request(request({ token: await keys.sign() }), {
          body: nested().body,
          method: 'POST',
        }),
      )

      expect(users).toMatchInlineSnapshot(`[]`)
      expect(await summary(response)).toMatchInlineSnapshot(`
        {
          "message": "Invalid request: the body nests too deep to relay. Send a request with less nesting.",
          "reason": "invalid_request",
          "status": 400,
        }
      `)
    },
  )

  test('accepts multiple spaces after the DPoP scheme', async () => {
    const [keys, dpop] = await Promise.all([issuer(), Dpop.create()])
    const accounts = instance(keys, {
      authorize: () => new Response(null, { status: 204 }),
    })
    const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = await Dpop.proof(dpop, {
      accessToken: token,
      method: 'POST',
      url: 'https://app.example/api/relay',
    })
    const input = request({ dpop: proof })
    input.headers.set('authorization', `DPoP  ${token}`)

    const response = await accounts.relay.fetch(input)

    expect(response.status).toMatchInlineSnapshot(`204`)
  })

  test('verifies a DPoP proof of the public URL with `url`, behind a proxy that terminates TLS', async () => {
    const keys = await issuer()
    const dpop = await Dpop.create()
    const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = await Dpop.proof(dpop, {
      accessToken: token,
      method: 'POST',
      url: 'https://app.example/api/relay',
    })
    const internal = () =>
      request({ dpop: proof, token, url: 'http://10.0.0.1/api/relay' })
    const without = instance(keys)
    const behind = instance(keys, { url: 'https://app.example/api/relay' })

    const refused = await without.relay.fetch(internal())
    const accepted = await behind.relay.fetch(internal())

    expect((await summary(refused)).status).toMatchInlineSnapshot(`401`)
    expect((await summary(accepted)).status).toMatchInlineSnapshot(`503`)
  })

  test('verifies a DPoP proof with `url` as the public origin, to which the path of the request applies, as the `tokens` plugin takes it', async () => {
    const keys = await issuer()
    const dpop = await Dpop.create()
    const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = () =>
      Dpop.proof(dpop, {
        accessToken: token,
        method: 'POST',
        url: 'https://app.example/api/relay',
      })
    const internal = async () =>
      request({ dpop: await proof(), token, url: 'http://10.0.0.1/api/relay' })
    const origin = instance(keys, { url: 'https://app.example' })
    const route = instance(keys, { url: 'https://app.example/api/relay' })

    const statuses = [
      (await origin.relay.fetch(await internal())).status,
      (await route.relay.fetch(await internal())).status,
    ]

    expect(statuses).toMatchInlineSnapshot(`
      [
        503,
        503,
      ]
    `)
  })

  test('refuses a DPoP proof of another origin with `url` as the public origin, also for a request URL with an opaque path', async () => {
    const keys = await issuer()
    const dpop = await Dpop.create()
    const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = () =>
      Dpop.proof(dpop, {
        accessToken: token,
        method: 'POST',
        url: 'https://other.example/api/relay',
      })
    const accounts = instance(keys, { url: 'https://app.example' })

    const statuses = [
      (
        await accounts.relay.fetch(
          request({
            dpop: await proof(),
            token,
            url: 'http://10.0.0.1/api/relay',
          }),
        )
      ).status,
      (
        await accounts.relay.fetch(
          request({
            dpop: await proof(),
            token,
            url: 'relay-adapter:@other.example/api/relay',
          }),
        )
      ).status,
    ]

    expect(statuses).toMatchInlineSnapshot(`
      [
        401,
        401,
      ]
    `)
  })

  test('relays a Bearer request with `url` as a URL that is not HTTP(S) and so has no origin', async () => {
    const keys = await issuer()
    const token = await keys.sign()
    const accounts = instance(keys, { url: 'custom://relay.example/' })

    const response = await accounts.relay.fetch(request({ token }))

    expect(response.status).toMatchInlineSnapshot(`503`)
  })

  test('verifies a DPoP proof of a public route at the root, which a proxy maps to another path, with `url` as a function', async () => {
    const keys = await issuer()
    const dpop = await Dpop.create()
    const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = () =>
      Dpop.proof(dpop, {
        accessToken: token,
        method: 'POST',
        url: 'https://relay.app.example/',
      })
    const internal = async () =>
      request({ dpop: await proof(), token, url: 'http://10.0.0.1/api/relay' })
    const origin = instance(keys, { url: 'https://relay.app.example' })
    const route = instance(keys, { url: () => 'https://relay.app.example/' })

    const statuses = [
      (await origin.relay.fetch(await internal())).status,
      (await route.relay.fetch(await internal())).status,
    ]

    expect(statuses).toMatchInlineSnapshot(`
      [
        401,
        503,
      ]
    `)
  })

  test('refuses a DPoP request whose token or proof fails with a DPoP challenge, and a Bearer request with a Bearer challenge', async () => {
    const keys = await issuer()
    const accounts = instance(keys)
    const dpop = await Dpop.create()
    const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = await Dpop.proof(dpop, {
      accessToken: token,
      method: 'POST',
      url: 'https://app.example/api/other',
    })

    const responses = await Promise.all([
      accounts.relay.fetch(request({ dpop: proof, token })),
      accounts.relay.fetch(
        request({
          token: await keys.sign({ clientId: 'https://other.example' }),
        }),
      ),
    ])

    expect(
      responses.map((response) => [
        response.status,
        response.headers.get('www-authenticate'),
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          401,
          "DPoP error="invalid_dpop_proof", algs="ES256 EdDSA"",
        ],
        [
          401,
          "Bearer error="invalid_token"",
        ],
      ]
    `)
  })

  test('refuses a DPoP token with the Bearer scheme and no proof with invalid_token', async () => {
    const keys = await issuer()
    const dpop = await Dpop.create()
    const verifier = AccessToken.create(instance(keys).config)

    const error = await verifier
      .verify({
        accessToken: await keys.sign({ jkt: Dpop.thumbprint(dpop) }),
        dpop: {
          method: 'POST',
          proof: null,
          scheme: 'Bearer',
          url: 'https://app.example/api/relay',
        },
      })
      .catch((error: AccessToken.InvalidError) => error.reason)

    expect(error).toMatchInlineSnapshot(`"invalid_token"`)
  })

  test('refuses authorization schemes other than Bearer and DPoP with 401 and invalid_token, without fetching the key set', async () => {
    const keys = await issuer()
    const { methods, plugin } = refusal()
    let jwksFetches = 0
    const token = await keys.sign()
    const accounts = Accounts.create({
      chain: 'testnet',
      clientId: 'https://app.example',
      fetch: (input, init) => {
        jwksFetches++
        return keys.fetch(input, init)
      },
      plugins: [
        viem({
          transport: custom({ request: () => Promise.resolve(undefined) }),
        }),
        relay({ plugins: [plugin] }),
      ],
      url,
    })

    const response = await accounts.relay.fetch(
      new Request('https://app.example/api/relay', {
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'eth_fillTransaction',
          params: [{}],
        }),
        headers: {
          authorization: `Basic ${token}`,
          'content-type': 'application/json',
        },
        method: 'POST',
      }),
    )

    expect({
      body: await response.json(),
      challenge: response.headers.get('www-authenticate'),
      jwksFetches,
      methods,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": {
            "code": -32002,
            "data": {
              "reason": "invalid_token",
            },
            "message": "Invalid access token: the request carries no valid access token of the app. Sign in again.",
          },
          "id": null,
          "jsonrpc": "2.0",
        },
        "challenge": "Bearer error="invalid_token"",
        "jwksFetches": 0,
        "methods": [],
        "status": 401,
      }
    `)
  })

  test('refuses a repeated DPoP proof with 401 and invalid_dpop_proof, and relays a new proof and a repeated Bearer token', async () => {
    const keys = await issuer()
    const accounts = instance(keys)
    const dpop = await Dpop.create()
    const bound = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = () =>
      Dpop.proof(dpop, {
        accessToken: bound,
        method: 'POST',
        url: 'https://app.example/api/relay',
      })
    const captured = await proof()
    const bearer = await keys.sign()

    const first = await accounts.relay.fetch(
      request({ dpop: captured, token: bound }),
    )
    const replayed = await accounts.relay.fetch(
      request({ dpop: captured, token: bound }),
    )
    const fresh = await accounts.relay.fetch(
      request({ dpop: await proof(), token: bound }),
    )
    const bearers = await Promise.all([
      accounts.relay.fetch(request({ token: bearer })),
      accounts.relay.fetch(request({ token: bearer })),
    ])

    expect((await summary(first)).status).toMatchInlineSnapshot(`503`)
    expect(replayed.headers.get('www-authenticate')).toMatchInlineSnapshot(
      `"DPoP error="invalid_dpop_proof""`,
    )
    expect(await summary(replayed)).toMatchInlineSnapshot(`
      {
        "message": "Invalid DPoP proof: the route accepted this proof already, or it expired or names a \`jti\` above 256 characters. Send a new proof with each request.",
        "reason": "invalid_dpop_proof",
        "status": 401,
      }
    `)
    expect((await summary(fresh)).status).toMatchInlineSnapshot(`503`)
    expect(
      await Promise.all(
        bearers.map(async (entry) => (await summary(entry)).status),
      ),
    ).toMatchInlineSnapshot(`
      [
        503,
        503,
      ]
    `)
  })

  test('refuses the proofs of one DPoP key above 1,000 unexpired ones with 429, and relays the proofs of another key', async () => {
    const keys = await issuer()
    const accounts = instance(keys)
    const [busy, other] = [await Dpop.create(), await Dpop.create()]
    const send = async (dpop: Dpop.Dpop) => {
      const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
      const proof = await Dpop.proof(dpop, {
        accessToken: token,
        method: 'POST',
        url: 'https://app.example/api/relay',
      })
      return await summary(
        await accounts.relay.fetch(request({ dpop: proof, token })),
      )
    }

    const statuses = new Set<number>()
    for (let index = 0; index < 1_000; index++)
      statuses.add((await send(busy)).status)
    const limited = await send(busy)
    const another = await send(other)

    expect([...statuses]).toMatchInlineSnapshot(`
      [
        503,
      ]
    `)
    expect(limited).toMatchInlineSnapshot(`
      {
        "message": "Too many requests: the DPoP key holds too many unexpired proofs of the route. Retry later.",
        "reason": "rate_limited",
        "status": 429,
      }
    `)
    expect(another.status).toMatchInlineSnapshot(`503`)
  }, 60_000)

  test('refuses a repeated proof whose first request `authorize` refused, so no copy relays another body', async () => {
    const keys = await issuer()
    let open = false
    const accounts = instance(keys, {
      authorize: () =>
        open
          ? undefined
          : Response.json({ error: 'slow_down' }, { status: 429 }),
    })
    const dpop = await Dpop.create()
    const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = await Dpop.proof(dpop, {
      accessToken: token,
      method: 'POST',
      url: 'https://app.example/api/relay',
    })

    const refused = await accounts.relay.fetch(request({ dpop: proof, token }))
    open = true
    const repeated = await accounts.relay.fetch(request({ dpop: proof, token }))

    expect(refused.status).toMatchInlineSnapshot(`429`)
    expect((await summary(repeated)).reason).toMatchInlineSnapshot(
      `"invalid_dpop_proof"`,
    )
  })

  test('deletes each expired proof before the limits apply, also behind a later proof that expires last', async () => {
    const keys = await issuer()
    const accounts = instance(keys)
    const [early, busy] = [await Dpop.create(), await Dpop.create()]
    const send = async (
      dpop: Dpop.Dpop,
      options: { iat?: number | undefined } = {},
    ) => {
      const token = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
      const proof = await sign(dpop, {
        accessToken: token,
        iat: options.iat,
        jti: crypto.randomUUID(),
        url: 'https://app.example/api/relay',
      })
      return (
        await summary(
          await accounts.relay.fetch(request({ dpop: proof, token })),
        )
      ).status
    }
    const now = Math.floor(Date.now() / 1000)

    // A clock ahead of the route's dates the first proof late, so it expires after the others.
    await send(early, { iat: now + 50 })
    // The verifier accepts a proof for 361 seconds after its `iat`, so these expire within 6 seconds.
    for (let index = 0; index < 1_000; index++)
      await send(busy, { iat: now - 355 })
    const limited = await send(busy)

    expect(limited).toMatchInlineSnapshot(`429`)
    await expect
      .poll(() => send(busy), { interval: 500, timeout: 15_000 })
      .toBe(503)
  }, 60_000)

  test('refuses a DPoP proof whose jti exceeds 256 characters with 401, before it holds the proof', async () => {
    const keys = await issuer()
    const accounts = instance(keys)
    const dpop = await Dpop.create()
    const bound = await keys.sign({ jkt: Dpop.thumbprint(dpop) })
    const proof = await sign(dpop, {
      accessToken: bound,
      jti: 'a'.repeat(257),
      url: 'https://app.example/api/relay',
    })

    const response = await accounts.relay.fetch(
      request({ dpop: proof, token: bound }),
    )

    expect((await summary(response)).reason).toMatchInlineSnapshot(
      `"invalid_dpop_proof"`,
    )
  })

  test("accepts a resource's tokens only with its `audience` in `verify`", async () => {
    const keys = await issuer()
    const token = await keys.sign({ audience: 'https://api.example' })
    const implicit = instance(keys, {}, { resource: 'https://api.example' })
    const accounts = instance(
      keys,
      { verify: { audience: 'https://api.example' } },
      { resource: 'https://api.example' },
    )

    const refused = await implicit.relay.fetch(request({ token }))

    const response = await accounts.relay.fetch(request({ token }))

    expect((await summary(refused)).status).toMatchInlineSnapshot(`401`)
    expect((await summary(response)).status).toMatchInlineSnapshot(`503`)
  })
})

/** The instance's Tempo ID, and the issuer of its tokens. */
const url = 'https://id.test'

/** Returns an instance on Tempo testnet whose relay route sends to a Tempo API that nothing serves. */
function instance(
  keys: { fetch: typeof globalThis.fetch },
  options:
    | Pick<relay.Options.Verified, 'authorize' | 'url' | 'verify'>
    | { verify: false } = {},
  config: { resource?: string | undefined } = {},
) {
  return Accounts.create({
    ...config,
    clientId: 'https://app.example',
    chain: 'testnet',
    fetch: keys.fetch,
    plugins: [
      relay({ apiKey: 'test', apiUrl: 'http://127.0.0.1:9', ...options }),
    ],
    url,
  })
}

/** Returns the code and message of the JSON-RPC error of `response`. */
async function failure(response: Response) {
  const body = (await response.json()) as {
    error?: { code?: number; message?: string }
  }
  return { code: body.error?.code, message: body.error?.message }
}

/** Returns a DPoP proof of a \`POST\` to \`url\` with its own \`jti\`, which \`Dpop.proof\` generates. */
async function sign(
  dpop: Dpop.Dpop,
  options: {
    accessToken: string
    iat?: number | undefined
    jti: string
    url: string
  },
) {
  const encode = (value: unknown) =>
    Base64.fromString(JSON.stringify(value), { pad: false, url: true })
  const input = [
    encode({ alg: 'ES256', jwk: dpop.jwk, typ: 'dpop+jwt' }),
    encode({
      ath: Base64.fromBytes(
        Hash.sha256(Bytes.fromString(options.accessToken)),
        {
          pad: false,
          url: true,
        },
      ),
      htm: 'POST',
      htu: options.url,
      iat: options.iat ?? Math.floor(Date.now() / 1000),
      jti: options.jti,
    }),
  ].join('.')
  const signature = await crypto.subtle.sign(
    { hash: 'SHA-256', name: 'ECDSA' },
    dpop.privateKey,
    new TextEncoder().encode(input),
  )
  return `${input}.${Base64.fromBytes(new Uint8Array(signature), { pad: false, url: true })}`
}

/** Returns a fee payer, and the hash of each payload that it signs. */
function feePayer() {
  const signed: string[] = []
  const key = privateKeyToAccount(generatePrivateKey())
  const account = {
    ...key,
    sign: (parameters: Parameters<typeof key.sign>[0]) => {
      signed.push(parameters.hash)
      return key.sign(parameters)
    },
  }
  return { account, signed }
}

/** Returns a signer of access tokens, and a `fetch` that serves its key set at Tempo ID's JWKS URL. */
async function issuer() {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'test' }
  return {
    fetch: (() =>
      Promise.resolve(
        Response.json({ keys: [jwk] }),
      )) as unknown as typeof globalThis.fetch,
    sign: (
      options: {
        audience?: string | undefined
        clientId?: string | undefined
        jkt?: string | undefined
      } = {},
    ) =>
      new SignJWT({
        client_id: options.clientId ?? 'https://app.example',
        ...(options.jkt ? { cnf: { jkt: options.jkt } } : {}),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test', typ: 'at+jwt' })
        .setAudience(options.audience ?? url)
        .setExpirationTime('5m')
        .setIssuedAt()
        .setIssuer(url)
        .setSubject('user_1')
        .sign(privateKey),
  }
}

/** The private key of the sender of each transaction of the fee payer's tests. */
const sender = generatePrivateKey()

/** Returns a fill that names its sender, gas, nonce, and fee cap, which a fee payer signs without a node. */
function prepared() {
  return {
    from: privateKeyToAccount(sender).address,
    gas: '0x7a120',
    maxFeePerGas: '0x2540be400',
    nonce: '0x1',
    to: '0x00000000000000000000000000000000deadbeef',
  }
}

/** Returns a transaction of `chainId` that its sender signed, and that asks for a fee payer's signature. */
function raw(chainId: number) {
  const envelope = TxEnvelopeTempo.from({
    calls: [{ to: '0x00000000000000000000000000000000deadbeef' }],
    chainId,
    feePayerSignature: null,
    gas: 500_000n,
    maxFeePerGas: 10_000_000_000n,
    maxPriorityFeePerGas: 10_000_000_000n,
    nonce: 1n,
    validBefore: Math.floor(Date.now() / 1_000) + 600,
  })
  const signature = Secp256k1.sign({
    payload: TxEnvelopeTempo.getSignPayload(envelope),
    privateKey: sender,
  })
  return TxEnvelopeTempo.serialize(envelope, {
    signature: SignatureEnvelope.from(signature),
  })
}

/** Returns a relay plugin that refuses each request, and the method of each request that it receives. */
function refusal() {
  const methods: string[] = []
  const plugin: Relay.Plugin = {
    handleRequest(context) {
      methods.push(context.request.method)
      return Promise.reject(
        new Error('Refused sponsorship: the app sponsors no transaction.'),
      )
    },
  }
  return { methods, plugin }
}

/**
 * Returns a fill request to the route at `url`, or a batch of one, with `token` as a Bearer token,
 * or as a DPoP token with `dpop`.
 */
function request(
  options: {
    batch?: boolean | undefined
    dpop?: string | undefined
    token?: string | undefined
    url?: string | undefined
  } = {},
) {
  const { batch, dpop, token } = options
  const fill = {
    id: 1,
    jsonrpc: '2.0',
    method: 'eth_fillTransaction',
    params: [{}],
  }
  return new Request(options.url ?? 'https://app.example/api/relay', {
    body: JSON.stringify(batch ? [fill] : fill),
    headers: {
      'content-type': 'application/json',
      ...(token
        ? { authorization: dpop ? `DPoP ${token}` : `Bearer ${token}` }
        : {}),
      ...(dpop ? { dpop } : {}),
    },
    method: 'POST',
  })
}

/**
 * Returns the `init` of a request whose body is a stream of 32 chunks of 64 KiB, with no declared
 * size, and `read`, which returns the count of the chunks that its reader pulled.
 */
function large() {
  const chunk = new Uint8Array(64 * 1024).fill(0x20)
  let pulled = 0
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled === 32) return controller.close()
        pulled++
        controller.enqueue(chunk)
      },
    },
    // The stream holds no chunk before its reader asks for one, so `pulled` counts the reads.
    { highWaterMark: 0 },
  )
  return {
    init: { body, duplex: 'half' } as RequestInit,
    read: () => pulled,
  }
}

/**
 * Returns a JSON object of 100,000 nested objects as `body`, and as `encodes` whether the runtime's
 * `JSON.stringify` encodes what its `JSON.parse` returns for it.
 */
function nested() {
  const body = `${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}`
  const encodes = (() => {
    try {
      JSON.stringify(JSON.parse(body))
      return true
    } catch {
      return false
    }
  })()
  return { body, encodes }
}

/** Returns a request to the route of `method` with `parameter`, with `token` as a Bearer token. */
function rpc(token: string, method: string, parameter: unknown) {
  return new Request('https://app.example/api/relay', {
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method,
      params: [parameter],
    }),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    method: 'POST',
  })
}

/** Returns an instance whose relay route forwards each request, unverified, to a Tempo API that `listener` serves. */
async function forwarding(listener: Http.RequestListener) {
  const server = Http.createServer(listener)
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  )
  onTestFinished(async () => {
    // A request that never receives its response would hold the server open.
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return Accounts.create({
    chain: 'testnet',
    clientId: 'https://app.example',
    plugins: [
      relay({
        apiKey: 'test',
        apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        verify: false,
      }),
    ],
    url,
  })
}

/** Returns an instance on Tempo testnet whose relay route runs Viem's relay over a node that nothing serves. */
function sponsor(
  keys: { fetch: typeof globalThis.fetch },
  options: (relay.Options.Viem.Account | relay.Options.Viem.Plugins) &
    Pick<relay.Options.Viem, 'chainId'>,
) {
  return Accounts.create({
    clientId: 'https://app.example',
    chain: 'testnet',
    fetch: keys.fetch,
    plugins: [
      viem({
        transport: custom({
          request: () => Promise.reject(new Error('No node listens.')),
        }),
      }),
      relay(options),
    ],
    url,
  })
}

/** Returns the status of `response`, and the reason and message of its body's error. */
async function summary(response: Response) {
  const body = (await response.json()) as {
    error?: string | { data?: { reason?: string }; message?: string }
  }
  const error = body.error
  if (typeof error === 'string')
    return { reason: error, status: response.status }
  return {
    message: error?.message,
    reason: error?.data?.reason,
    status: response.status,
  }
}
