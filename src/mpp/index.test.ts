/**
 * Runs the `mpp` plugin without a server: payments of a session whose access key expired, and of a
 * named account outside a page, which the payer refuses before any request.
 * @module
 */
import { AbortController as NativeAbortController } from 'abort-controller'
import { PGlite } from '@electric-sql/pglite'
import Esbuild from 'esbuild'
import { Challenge, Credential } from 'mppx'
import { Mppx, Store as MppxStore, tempo } from 'mppx/server'
import { Methods, Proof, Session as Tip1034 } from 'mppx/tempo'
import * as ChildProcess from 'node:child_process'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type * as Net from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Stream from 'node:stream'
import { Address, Base64, Bytes, Hash, type Hex, Secp256k1 } from 'ox'
import { KeyAuthorization, TempoAddress, TxEnvelopeTempo } from 'ox/tempo'
import {
  createClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  http,
  RpcRequestError,
  type Transport,
  zeroAddress,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { describe, expect, onTestFinished, test, vi } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Guest from '../actions/guest.js'
import * as AccessKey from '../internal/AccessKey.js'
import * as DefaultAccounts from '../internal/DefaultAccounts.js'
import * as Dpop from '../internal/Dpop.js'
import * as Payer from '../internal/mpp/Payer.js'
import * as Retry from '../internal/viem/Retry.js'
import * as Plugin from '../Plugin.js'
import { backend } from '../plugins/backend.js'
import { device } from '../plugins/device.js'
import { viem } from '../plugins/viem.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import {
  BalanceError,
  ChainError,
  LimitError,
  MaxAmountRequiredError,
  mpp,
} from './index.js'

describe('mpp', () => {
  test.each([
    { allowedChainIds: undefined },
    { allowedChainIds: [42431, 4217] },
  ])(
    'refuses a session challenge on another chain with allowedChainIds %s',
    async (options) => {
      const challenge = Challenge.fromMethod(Methods.session, {
        id: 'wrong-chain',
        realm: 'mpp.test',
        request: {
          amount: '0.01',
          chainId: 4217,
          currency: '0x20c0000000000000000000000000000000000000',
          decimals: 6,
          recipient: '0x00000000000000000000000000000000000000aa',
          sessionProtocol: 'v2',
          suggestedDeposit: '5',
          unitType: 'request',
        },
      })
      const credentials: boolean[] = []
      const accounts = instance({
        fetch: ((input, init) => {
          credentials.push(
            new Headers(
              init?.headers ??
                (input instanceof Request ? input.headers : undefined),
            ).has('Authorization'),
          )
          return Promise.resolve(
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
              status: 402,
            }),
          )
        }) as typeof globalThis.fetch,
      })
      await expect(
        (async () => {
          const manager = accounts
            .mpp({ session: session({ expiry: 3600 }) })
            .session(options)
          return manager.fetch('https://mpp.test/paid')
        })(),
      ).rejects.toThrow(ChainError)
      expect(credentials).toEqual([false])
    },
  )

  test.each([{ allowedChainIds: [] }, { allowedChainIds: [4217] }])(
    'refuses an allowlist excluding the payer before requests: %j',
    ({ allowedChainIds }) => {
      const fetch = vi.fn()
      const accounts = instance({ fetch })
      expect(() =>
        accounts
          .mpp({ session: session({ expiry: 3600 }) })
          .session({ allowedChainIds }),
      ).toThrow('Include chain 42431 in allowedChainIds')
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  test('refuses an inherited allowlist excluding the payer before requests, as an own one', () => {
    const accounts = instance({})
    // An options object that inherits `allowedChainIds`, as one that a class or `Object.create` makes.
    const parameters = Object.create({ allowedChainIds: [4217] }) as {
      allowedChainIds?: readonly number[] | undefined
    }

    expect(() =>
      accounts.mpp({ session: session({ expiry: 3600 }) }).session(parameters),
    ).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: The session excludes payer chain 42431. Include chain 42431 in allowedChainIds.]`,
    )
  })

  test("reads each option of a session manager from the caller's options, with them as a getter's receiver", () => {
    const accounts = instance({})
    // Whether each read of `maxDeposit` ran with the caller's options as the getter's receiver.
    const receivers: boolean[] = []
    // Frozen, as an app's constant options can be.
    const parameters: { readonly maxDeposit: string } = Object.freeze({
      get maxDeposit(): string {
        receivers.push(this === parameters)
        return this === parameters ? '1' : 'another'
      },
    })

    accounts.mpp({ session: session({ expiry: 3600 }) }).session(parameters)

    expect(receivers).toMatchInlineSnapshot(`
      [
        true,
        true,
        true,
      ]
    `)
  })

  test.each([
    { chainless: false, skip: false },
    { chainless: true, skip: false },
    { chainless: false, skip: 'data' },
    { chainless: false, skip: 'inherited' },
    { chainless: false, skip: 'non-enumerable' },
    { chainless: false, skip: 'inherited', stream: true },
    { chainless: false, skip: 'non-enumerable', stream: true },
  ])(
    'selects a payable session offer before signing: %j',
    async ({ chainless, skip, stream }) => {
      const stopped = new Error('account resolution reached')
      const resolveAccount = vi.fn((_parameters: { chainId: number }) =>
        Promise.reject(stopped),
      )
      const offers = [4217, chainless ? undefined : 42431].map((chainId) =>
        Challenge.fromMethod(Methods.session, {
          id: String(chainId),
          realm: 'mpp.test',
          request: {
            amount: '0.01',
            ...(chainId === undefined ? {} : { chainId }),
            currency: '0x20c0000000000000000000000000000000000000',
            decimals: 6,
            recipient: '0x00000000000000000000000000000000000000aa',
            sessionProtocol: 'v2',
            suggestedDeposit: '5',
            unitType: 'request',
          },
        }),
      )
      const credentials: boolean[] = []
      const store = Store.memory()
      const guarded = skip === 'inherited' || skip === 'non-enumerable'
      const accounts = instance({
        chain: guarded ? 42431 : 4217,
        fetch: ((input, init) => {
          credentials.push(
            new Headers(
              init?.headers ??
                (input instanceof Request ? input.headers : undefined),
            ).has('Authorization'),
          )
          return Promise.resolve(
            new Response(null, {
              status: 402,
              headers: {
                'WWW-Authenticate': offers.map(Challenge.serialize).join(', '),
              },
            }),
          )
        }) as typeof globalThis.fetch,
        store,
      })
      const held = session({ expiry: 3600 })
      const parameters = {
        allowedChainIds: [42431, 42431, 4217],
        resolveAccount,
      }
      const manager = await (async () => {
        if (!guarded) return accounts.mpp({ session: held }).session(parameters)
        await store.setItem(name, { state: { session: held }, version: 0 })
        await accounts.session.get()
        return accounts.mpp.session(parameters)
      })()
      if (skip) {
        const calls: string[] = []
        const orderChallenges = () => {
          calls.push('veto')
          return []
        }
        const init = { signal: new AbortController().signal }
        if (skip === 'data') Object.assign(init, { orderChallenges })
        else {
          const target = skip === 'inherited' ? {} : init
          if (target !== init) Object.setPrototypeOf(init, target)
          Object.defineProperty(target, 'orderChallenges', {
            get() {
              calls.push('read')
              return orderChallenges
            },
          })
        }

        const request = stream
          ? manager.sse('https://mpp.test/paid', init)
          : manager.fetch('https://mpp.test/paid', init)

        await expect(request).rejects.toThrow('No method found for challenges')
        if (skip === 'data')
          expect(calls.join(',')).toMatchInlineSnapshot('"veto"')
        else expect(calls.join(',')).toMatchInlineSnapshot('"read,veto"')
        expect(resolveAccount).not.toHaveBeenCalled()
      } else {
        await expect(manager.fetch('https://mpp.test/paid')).rejects.toBe(
          stopped,
        )
        expect(resolveAccount).toHaveBeenCalledOnce()
        expect(resolveAccount.mock.calls[0]?.[0]).toMatchObject({
          chainId: 42431,
        })
      }
      expect(credentials).toEqual([false])
    },
  )

  test('sends one fill for a charge of an access key that the chain holds revoked, and no fallback reads of the nonce, the fees, or the gas', async () => {
    const sent: string[] = []
    // The node refuses each call of the access key, as Tempo's node refuses a revoked one.
    const transport = custom(
      {
        request(request: { method: string }) {
          if (request.method === 'eth_chainId') return Promise.resolve('0xa5bf')
          sent.push(request.method)
          return Promise.reject(
            Object.assign(
              new Error(
                'keychain validation failed: AccountKeychainError(KeyAlreadyRevoked(KeyAlreadyRevoked))',
              ),
              { code: -32003 },
            ),
          )
        },
      },
      { retryCount: 0 },
    )
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'revoked',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: session({ expiry: 86_400 }) },
      version: 0,
    })
    const accounts = instance({
      fetch: () =>
        Promise.resolve(
          new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
            status: 402,
          }),
        ),
      store,
      transport,
    })
    await accounts.session.get()

    const error = await accounts
      .fetch('https://mpp.test/paid')
      .catch((error: unknown) => (error as Error).name)

    expect({ error, sent }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.AccessKeyRequiredError",
        "sent": [
          "eth_fillTransaction",
        ],
      }
    `)
  })

  test.each([
    [
      'charge',
      'keychain validation failed: AccountKeychainError(KeyAlreadyRevoked(KeyAlreadyRevoked))',
    ],
    [
      'session',
      'keychain validation failed: AccountKeychainError(KeyAlreadyRevoked(KeyAlreadyRevoked))',
    ],
    ['charge', 'KeyAlreadyRevoked'],
    [
      'session',
      'keychain precompile error: Account keychain error: KeyAlreadyRevoked()',
    ],
  ] as const)(
    'sends two fills for a %s of a fixed session without a store and skips fallback reads after %s',
    async (intent, refusal) => {
      const sent: string[] = []
      // The node refuses the key authorization of a registered access key first, then the revoked
      // access key.
      const transport = custom(
        {
          request(request: {
            method: string
            params?: readonly { keyAuthorization?: unknown }[]
          }) {
            sent.push(request.method)
            if (request.method === 'eth_getBlockByNumber')
              return Promise.resolve({ baseFeePerGas: '0x1', number: '0x1' })
            if (request.method === 'eth_maxPriorityFeePerGas')
              return Promise.resolve('0x1')
            return Promise.reject(
              Object.assign(
                new Error(
                  request.params?.[0]?.keyAuthorization
                    ? 'keychain precompile error: Account keychain error: KeyAlreadyExists(KeyAlreadyExists)'
                    : refusal,
                ),
                { code: -32003 },
              ),
            )
          },
        },
        { retryCount: 0 },
      )
      const request = {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      } as const
      const challenge =
        intent === 'charge'
          ? Challenge.fromMethod(Methods.charge, {
              id: 'revoked',
              realm: 'mpp.test',
              request,
            })
          : Challenge.fromMethod(Methods.session, {
              id: 'revoked',
              realm: 'mpp.test',
              request: {
                ...request,
                sessionProtocol: 'v2',
                suggestedDeposit: '0.05',
                unitType: 'request',
              },
            })
      const accounts = instance({
        fetch: () =>
          Promise.resolve(
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
              status: 402,
            }),
          ),
        transport,
      })
      const payer = accounts.mpp({ session: session({ expiry: 3600 }) })

      const error = await (intent === 'charge' ? payer : payer.session())
        .fetch('https://mpp.test/paid')
        .then(
          () => undefined,
          (error: Error) => error.name,
        )

      expect(error).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)
      expect(sent).toMatchInlineSnapshot(`
        [
          "eth_fillTransaction",
          "eth_fillTransaction",
        ]
      `)
    },
  )

  test.each(['fixed', 'instance'] as const)(
    "rejects a charge above the access key's whole limit with Accounts.AccessKeyRequiredError once the chain holds the %s session's access key revoked",
    async (kind) => {
      const token = '0x20c0000000000000000000000000000000000000'
      const reads: string[] = []
      // The chain's keychain clears each field of a revoked access key but `isRevoked`.
      const transport = custom(
        {
          // oxlint-disable-next-line typescript/require-await
          async request(request: { method: string; params?: unknown }) {
            if (request.method !== 'eth_call')
              throw new Error(`The node does not answer ${request.method}.`)
            const [call] = request.params as [{ data: Hex.Hex }]
            const { functionName } = decodeFunctionData({
              abi: Abis.accountKeychain,
              data: call.data,
            })
            reads.push(functionName)
            if (functionName === 'getKey')
              return encodeFunctionResult({
                abi: Abis.accountKeychain,
                functionName,
                result: {
                  enforceLimits: false,
                  expiry: 0n,
                  isRevoked: true,
                  keyId: zeroAddress,
                  signatureType: 0,
                },
              })
            return encodeFunctionResult({
              abi: Abis.accountKeychain,
              functionName: 'getRemainingLimitWithPeriod',
              result: [0n, 0n],
            })
          },
        },
        { retryCount: 0 },
      )
      const endpoint = server({ amount: '1' })
      const current = session({
        expiry: 3600,
        limits: [{ limit: 500_000n, token }],
      })
      const store = Store.memory()
      if (kind === 'instance')
        await store.setItem(name, { state: { session: current }, version: 0 })
      const accounts = instance({ fetch: endpoint.fetch, store, transport })
      const payer =
        kind === 'fixed'
          ? accounts.mpp({ session: current })
          : accounts.mpp({ mode: 'pull' })

      const error = await payer
        .fetch('http://mpp.test/fortune')
        .catch((error: unknown) => error)

      // A page with a live signer skips sign-in for an unsigned failure.
      expect(Retry.create().classify(error)).toMatchInlineSnapshot(`
        {
          "kind": "accessKey",
          "unsigned": true,
        }
      `)
      expect((error as Error).cause).toMatchInlineSnapshot(`undefined`)
      expect({
        credentials: endpoint.credentials,
        error: (error as Error).name,
        reads,
      }).toMatchInlineSnapshot(`
        {
          "credentials": [
            false,
          ],
          "error": "Accounts.AccessKeyRequiredError",
          "reads": [
            "getKey",
            "getRemainingLimitWithPeriod",
          ],
        }
      `)
    },
  )

  test.each(['fixed', 'instance'] as const)(
    'rejects a proof of the %s session with Accounts.AccessKeyRequiredError once the endpoint refuses it and the chain holds the access key revoked',
    async (kind) => {
      const { fetch, methods, transport } = keychain({ revoked: true })
      const store = Store.memory()
      if (kind === 'instance')
        await store.setItem(name, {
          state: { session: session({ expiry: 3600 }) },
          version: 0,
        })
      const accounts = instance({ fetch, store, transport })
      const payer =
        kind === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) })
          : accounts

      const error = await payer.fetch('https://mpp.test/proof').then(
        (response) => response.status,
        (error: unknown) => error,
      )

      expect(error).toMatchInlineSnapshot(
        `[Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.]`,
      )
      expect(methods).toMatchInlineSnapshot(`
        [
          "eth_call",
        ]
      `)
    },
  )

  test('preserves the endpoint refusal when the proof exceeds the credential decoder limit', async () => {
    const endpoint = server({ description: 'x'.repeat(50_000) })
    const payer = instance({ fetch: endpoint.fetch }).mpp({
      session: session({ expiry: 3600 }),
    })

    const response = await payer.fetch('https://mpp.test/proof')

    const credential = endpoint.requests[1]?.headers.get('authorization')
    expect((credential?.length ?? 0) > 65_536).toMatchInlineSnapshot(`true`)
    expect(response.status).toMatchInlineSnapshot(`402`)
    expect(response.bodyUsed).toMatchInlineSnapshot(`false`)
  })

  test('keeps the outcome of a failed request whose credential exceeds the decoder limit', async () => {
    const send = async (outcome: 'lost' | 'refused') => {
      const endpoint = server({ description: 'x'.repeat(50_000) })
      const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (!headers.has('authorization')) return endpoint.fetch(input, init)
        if (outcome === 'lost')
          return Promise.reject(new TypeError('fetch failed'))
        return Promise.resolve(new Response('failed', { status: 500 }))
      }) as typeof globalThis.fetch
      return await instance({ fetch })
        .mpp({ session: session({ expiry: 3600 }) })
        .fetch('https://mpp.test/proof', { body: 'hello', method: 'POST' })
        .then(
          (response) => response.text(),
          (error: unknown) => error,
        )
    }

    expect(await send('lost')).toMatchInlineSnapshot(
      `[TypeError: fetch failed]`,
    )
    expect(await send('refused')).toMatchInlineSnapshot(`"failed"`)
  })

  test('returns the refusal of a proof whose access key the chain does not hold revoked', async () => {
    const { fetch, methods, transport } = keychain({ revoked: false })
    const accounts = instance({ fetch, transport })

    const response = await accounts
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('https://mpp.test/proof')

    expect(response.status).toMatchInlineSnapshot(`402`)
    expect(await response.text()).toMatchInlineSnapshot(`"refused"`)
    expect(methods).toMatchInlineSnapshot(`
      [
        "eth_call",
      ]
    `)
  })

  test.each(['fixed', 'instance'] as const)(
    'refuses a request of a session manager of the %s session with Accounts.AccessKeyRequiredError once the chain holds its access key revoked',
    async (kind) => {
      // The node refuses each call of the access key, as it refuses a revoked one.
      const node = Http.createServer((request, response) => {
        let body = ''
        request.on('data', (chunk: Buffer) => (body += chunk))
        request.on('end', () => {
          const { id } = JSON.parse(body) as { id: number }
          response.setHeader('content-type', 'application/json')
          response.end(
            JSON.stringify({
              error: {
                code: -32003,
                message:
                  'keychain validation failed: AccountKeychainError(KeyAlreadyRevoked(KeyAlreadyRevoked))',
              },
              id,
              jsonrpc: '2.0',
            }),
          )
        })
      })
      await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve))
      onTestFinished(
        () => new Promise<void>((resolve) => node.close(() => resolve())),
      )
      const address = node.address()
      if (!address || typeof address === 'string') throw new Error('No port.')
      const challenge = Challenge.fromMethod(Methods.session, {
        id: 'revoked',
        realm: 'mpp.test',
        request: {
          amount: '0.01',
          chainId: 42431,
          currency: '0x20c0000000000000000000000000000000000000',
          decimals: 6,
          recipient: '0x00000000000000000000000000000000000000aa',
          sessionProtocol: 'v2',
          suggestedDeposit: '0.05',
          unitType: 'request',
        },
      })
      const store = Store.memory()
      if (kind === 'instance')
        await store.setItem(name, {
          state: { session: session({ expiry: 3600 }) },
          version: 0,
        })
      const accounts = instance({
        fetch: () =>
          Promise.resolve(
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
              status: 402,
            }),
          ),
        store,
        transport: http(`http://127.0.0.1:${address.port}`, { retryCount: 0 }),
      })
      const manager =
        kind === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) }).session()
          : accounts.mpp.session()

      const error = await manager
        .fetch('https://mpp.test/paid')
        .catch((error: unknown) => error)

      expect(error).toMatchInlineSnapshot(
        `[Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.]`,
      )
      expect((error as Error).cause instanceof Error).toMatchInlineSnapshot(
        `true`,
      )
    },
  )

  test.each(['fetch', 'mcp', 'session'] as const)(
    'refuses a payment of `%s` with Accounts.AccessKeyRequiredError outside a page for an access key that the chain holds expired or does not hold, as for a revoked one',
    async (kind) => {
      const errors: Record<string, unknown> = {}

      for (const name of [
        'ExpiryInPast',
        'KeyAlreadyRevoked',
        'KeyExpired',
        'KeyNotFound',
      ]) {
        const request = {
          amount: '0.01',
          chainId: 42431,
          currency: '0x20c0000000000000000000000000000000000000',
          decimals: 6,
          recipient: '0x00000000000000000000000000000000000000aa',
        } as const
        const challenge =
          kind === 'session'
            ? Challenge.fromMethod(Methods.session, {
                id: 'refused',
                realm: 'mpp.test',
                request: {
                  ...request,
                  sessionProtocol: 'v2',
                  suggestedDeposit: '0.05',
                  unitType: 'request',
                },
              })
            : Challenge.fromMethod(Methods.charge, {
                id: 'refused',
                realm: 'mpp.test',
                request,
              })
        const payer = instance({
          fetch: () =>
            Promise.resolve(
              new Response(null, {
                headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
                status: 402,
              }),
            ),
          // The server's clock reads the access key as live, while the node refuses it.
          transport: custom(
            {
              request: () =>
                Promise.reject(
                  Object.assign(
                    new Error(
                      `keychain validation failed: AccountKeychainError(${name}(${name}))`,
                    ),
                    { code: -32003 },
                  ),
                ),
            },
            { retryCount: 0 },
          ),
        }).mpp({ session: session({ expiry: 3600 }) })

        const error = await (async () => {
          if (kind === 'fetch') return payer.fetch('https://mpp.test/paid')
          if (kind === 'session')
            return payer.session().fetch('https://mpp.test/paid')
          return payer
            .mcp({
              callTool: () =>
                Promise.reject(
                  Object.assign(new Error('Payment Required'), {
                    code: -32042,
                    data: { challenges: [challenge], httpStatus: 402 },
                  }),
                ),
            })
            .callTool({ name: 'fortune' })
        })().then(
          () => undefined,
          (error: Error) => error,
        )
        errors[name] = {
          cause: error?.cause instanceof Error,
          name: error?.name,
        }
      }

      expect(errors).toMatchInlineSnapshot(`
        {
          "ExpiryInPast": {
            "cause": true,
            "name": "Accounts.AccessKeyRequiredError",
          },
          "KeyAlreadyRevoked": {
            "cause": true,
            "name": "Accounts.AccessKeyRequiredError",
          },
          "KeyExpired": {
            "cause": true,
            "name": "Accounts.AccessKeyRequiredError",
          },
          "KeyNotFound": {
            "cause": true,
            "name": "Accounts.AccessKeyRequiredError",
          },
        }
      `)
    },
  )

  test('preserves inherited payment opt-outs before creating a credential', async () => {
    const resolveAccount = vi.fn()
    const offer = Challenge.fromMethod(Methods.session, {
      id: 'payer-chain',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
        sessionProtocol: 'v2',
        suggestedDeposit: '5',
        unitType: 'request',
      },
    })
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': Challenge.serialize(offer) },
        }),
      ),
    )
    const manager = instance({ fetch })
      .mpp({ session: session({ expiry: 3600 }) })
      .session({ resolveAccount })
    const init = Object.create({
      headers: { 'Accept-Payment': 'tempo/session;q=0' },
    })
    await expect(manager.fetch('https://mpp.test/paid', init)).rejects.toThrow(
      'No method found for challenges',
    )
    expect(resolveAccount).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
  })

  test.each([
    { headers: 'inherited', payer: 'fixed' },
    { headers: 'inherited', payer: 'stored' },
    { headers: 'non-enumerable', payer: 'fixed' },
    { headers: 'non-enumerable', payer: 'stored' },
    { headers: 'proxied', payer: 'fixed' },
    { headers: 'proxied', payer: 'stored' },
  ] as const)(
    'sends no charge credential for a charge opt-out in $headers headers of a payer of a $payer session',
    async ({ headers, payer }) => {
      const store = Store.memory()
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const endpoint = server()
      const accounts = instance({ fetch: endpoint.fetch, store })
      const fetch =
        payer === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) }).fetch
          : accounts.fetch
      const optOut = { 'Accept-Payment': 'tempo/charge;q=0' }
      // A proxy can answer a read of `headers` that its own keys do not list.
      const init: RequestInit =
        headers === 'inherited'
          ? Object.create({ headers: optOut })
          : headers === 'non-enumerable'
            ? Object.defineProperty({}, 'headers', { value: optOut })
            : new Proxy(
                {},
                {
                  get: (_, key) => (key === 'headers' ? optOut : undefined),
                },
              )

      const error = await fetch('http://mpp.test/proof', init).catch(
        (error: Error) => error.message,
      )

      expect({ credentials: endpoint.credentials, error })
        .toMatchInlineSnapshot(`
        {
          "credentials": [
            false,
          ],
          "error": "No method found for challenges: tempo.charge. Available: tempo.charge",
        }
      `)
    },
  )

  test.each(['fixed', 'stored'] as const)(
    'sends the inherited members of `init` of a payer of a %s session',
    async (payer) => {
      const store = Store.memory()
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const endpoint = server()
      // A runtime's `fetch` reads its own options of `init`, such as undici's `dispatcher`.
      const dispatchers: unknown[] = []
      const accounts = instance({
        fetch: ((input, init) => {
          dispatchers.push(
            (init as { dispatcher?: unknown } | undefined)?.dispatcher,
          )
          return endpoint.fetch(input, init)
        }) as typeof globalThis.fetch,
        store,
      })
      const fetch =
        payer === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) }).fetch
          : accounts.fetch
      const init: RequestInit = Object.create({
        body: 'hello',
        dispatcher: 'dispatcher',
        method: 'POST',
      })

      await fetch('http://mpp.test/proof', init)

      expect({
        dispatchers,
        requests: await Promise.all(
          endpoint.requests.map(async (request) => ({
            body: await request.text(),
            method: request.method,
          })),
        ),
      }).toMatchInlineSnapshot(`
        {
          "dispatchers": [
            "dispatcher",
            "dispatcher",
            "dispatcher",
            "dispatcher",
          ],
          "requests": [
            {
              "body": "hello",
              "method": "POST",
            },
            {
              "body": "hello",
              "method": "POST",
            },
            {
              "body": "hello",
              "method": "POST",
            },
            {
              "body": "hello",
              "method": "POST",
            },
          ],
        }
      `)
    },
  )

  test.each(['fixed', 'stored'] as const)(
    'reads each member of `init` once for a payer of a %s session',
    async (payer) => {
      const store = Store.memory()
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const endpoint = server()
      const accounts = instance({ fetch: endpoint.fetch, store })
      const fetch =
        payer === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) }).fetch
          : accounts.fetch
      const methods = ['POST', 'PUT']
      const init: RequestInit = {
        body: 'hello',
        get method() {
          return methods.shift() ?? 'PATCH'
        },
      }

      await fetch('http://mpp.test/proof', init)

      expect(endpoint.requests.map((request) => request.method))
        .toMatchInlineSnapshot(`
        [
          "POST",
          "POST",
          "POST",
          "POST",
        ]
      `)
    },
  )

  test.each(['fixed', 'stored'] as const)(
    'reads the body of `init` once for a payer of a %s session, also to decide whether it can send again',
    async (payer) => {
      const store = Store.memory()
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const endpoint = server()
      const accounts = instance({ fetch: endpoint.fetch, store })
      const fetch =
        payer === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) }).fetch
          : accounts.fetch
      let reads = 0
      const init: RequestInit = {
        get body() {
          reads++
          return 'hello'
        },
        method: 'POST',
      }

      await fetch('http://mpp.test/proof', init)

      expect(reads).toMatchInlineSnapshot(`1`)
    },
  )

  test.each(['fixed', 'stored'] as const)(
    'keeps an own member of `init` that is `undefined` for a payer of a %s session, so no member of `Object.prototype` replaces it',
    async (payer) => {
      const store = Store.memory()
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const endpoint = server()
      // The dispatchers of the requests that reach the endpoint.
      const dispatchers: unknown[] = []
      const accounts = instance({
        fetch: (input, init) => {
          dispatchers.push(
            Object.getOwnPropertyDescriptor(init ?? {}, 'dispatcher')?.value,
          )
          return endpoint.fetch(input, init)
        },
        store,
      })
      const fetch =
        payer === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) }).fetch
          : accounts.fetch
      // A dispatcher that a dependency adds to `Object.prototype`.
      Object.defineProperty(Object.prototype, 'dispatcher', {
        configurable: true,
        get: () => 'ambient',
      })
      try {
        await fetch('http://mpp.test/proof', {
          dispatcher: undefined,
          method: 'PUT',
        } as RequestInit)
      } finally {
        delete (Object.prototype as { dispatcher?: unknown }).dispatcher
      }

      expect(dispatchers).toMatchInlineSnapshot(`
        [
          undefined,
          undefined,
          undefined,
          undefined,
        ]
      `)
    },
  )

  test.each(['fixed', 'stored'] as const)(
    'reads a member of `init` that answers `undefined` once for a payer of a %s session',
    async (payer) => {
      const store = Store.memory()
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const endpoint = server()
      const accounts = instance({ fetch: endpoint.fetch, store })
      const fetch =
        payer === 'fixed'
          ? accounts.mpp({ session: session({ expiry: 3600 }) }).fetch
          : accounts.fetch
      let reads = 0
      // The own getter shadows the `method` of the prototype.
      const init: RequestInit = Object.defineProperty(
        Object.create({ method: 'PUT' }),
        'method',
        { enumerable: true, get: () => (reads++ === 0 ? undefined : 'DELETE') },
      )

      await fetch('http://mpp.test/proof', init)

      expect(endpoint.requests.map((request) => request.method))
        .toMatchInlineSnapshot(`
          [
            "GET",
            "GET",
            "GET",
            "GET",
          ]
        `)
    },
  )

  test('sends a request of an `init` with a getter that throws', async () => {
    const endpoint = server()
    const fetch = instance({ fetch: endpoint.fetch }).mpp({
      session: session({ expiry: 3600 }),
    }).fetch
    // A `Request` subclass of a framework can add a getter that throws outside its request.
    class Init {
      body = 'hello'
      method = 'POST'
      get page(): never {
        throw new Error('page is read outside of a route')
      }
    }

    await fetch('http://mpp.test/proof', new Init() as RequestInit)

    expect(
      await Promise.all(
        endpoint.requests.map(async (request) => [
          request.method,
          await request.text(),
        ]),
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
      ]
    `)
  })

  test('copies an own getter of `init` for an option of the runtime', async () => {
    const endpoint = server()
    const dispatchers: unknown[] = []
    const fetch = instance({
      fetch: ((input, init) => {
        dispatchers.push(
          (init as { dispatcher?: unknown } | undefined)?.dispatcher,
        )
        return endpoint.fetch(input, init)
      }) as typeof globalThis.fetch,
    }).mpp({ session: session({ expiry: 3600 }) }).fetch
    const init = {
      get dispatcher() {
        return 'dispatcher'
      },
    }

    await fetch('http://mpp.test/proof', init as RequestInit)

    expect(dispatchers).toMatchInlineSnapshot(`
      [
        "dispatcher",
        "dispatcher",
        "dispatcher",
        "dispatcher",
      ]
    `)
  })

  test('copies an inherited member of `init` as its proxy answers it', async () => {
    const endpoint = server()
    const dispatchers: unknown[] = []
    const fetch = instance({
      fetch: ((input, init) => {
        dispatchers.push(
          (init as { dispatcher?: unknown } | undefined)?.dispatcher,
        )
        return endpoint.fetch(input, init)
      }) as typeof globalThis.fetch,
    }).mpp({ session: session({ expiry: 3600 }) }).fetch
    const init = new Proxy<RequestInit>(
      Object.create({ dispatcher: 'dispatcher' }),
      {
        get(target, key, receiver) {
          return key === 'dispatcher'
            ? 'proxied'
            : Reflect.get(target, key, receiver)
        },
      },
    )

    await fetch('http://mpp.test/proof', init)

    expect(dispatchers).toMatchInlineSnapshot(`
      [
        "proxied",
        "proxied",
        "proxied",
        "proxied",
      ]
    `)
  })

  test('sends a request of an `init` whose proxy throws on an inherited member', async () => {
    const endpoint = server()
    const fetch = instance({ fetch: endpoint.fetch }).mpp({
      session: session({ expiry: 3600 }),
    }).fetch
    const init = new Proxy<RequestInit>(
      Object.assign(Object.create({ metadata: 'metadata' }), {
        body: 'hello',
        method: 'POST',
      }),
      {
        get(target, key, receiver) {
          if (key === 'metadata')
            throw new Error('metadata is read outside of a route')
          return Reflect.get(target, key, receiver)
        },
      },
    )

    await fetch('http://mpp.test/proof', init)

    expect(
      await Promise.all(
        endpoint.requests.map(async (request) => [
          request.method,
          await request.text(),
        ]),
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
      ]
    `)
  })

  test('rejects a request of an `init` whose `dispatcher` throws', async () => {
    const endpoint = server()
    const fetch = instance({ fetch: endpoint.fetch }).mpp({
      session: session({ expiry: 3600 }),
    }).fetch
    const init = Object.create({
      get dispatcher(): never {
        throw new Error('dispatcher is refused')
      },
    }) as RequestInit

    await expect(
      fetch('http://mpp.test/proof', init),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: dispatcher is refused]`,
    )
    expect(endpoint.requests.length).toMatchInlineSnapshot(`0`)
  })

  test('reads the members of `init` in the order of `Request`', async () => {
    const endpoint = server()
    const reads: string[] = []
    const fetch = instance({ fetch: endpoint.fetch }).mpp({
      session: session({ expiry: 3600 }),
    }).fetch
    const init = new Proxy<RequestInit>(
      {},
      {
        get(target, key, receiver) {
          if (typeof key === 'string') reads.push(key)
          return Reflect.get(target, key, receiver)
        },
      },
    )

    await fetch('http://mpp.test/proof', init)

    expect([...new Set(reads)].slice(0, 16)).toMatchInlineSnapshot(`
      [
        "body",
        "cache",
        "credentials",
        "dispatcher",
        "duplex",
        "headers",
        "integrity",
        "keepalive",
        "method",
        "mode",
        "priority",
        "redirect",
        "referrer",
        "referrerPolicy",
        "signal",
        "window",
      ]
    `)
  })

  test('sends a request of an `init` that refuses to give its prototype', async () => {
    const endpoint = server()
    const fetch = instance({ fetch: endpoint.fetch }).mpp({
      session: session({ expiry: 3600 }),
    }).fetch
    const init = new Proxy<RequestInit>(
      { body: 'hello', method: 'POST' },
      {
        getPrototypeOf() {
          throw new Error('prototype is refused')
        },
      },
    )

    await fetch('http://mpp.test/proof', init)

    expect(
      await Promise.all(
        endpoint.requests.map(async (request) => [
          request.method,
          await request.text(),
        ]),
      ),
    ).toMatchInlineSnapshot(`
      [
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
        [
          "POST",
          "hello",
        ],
      ]
    `)
  })

  test('copies an own `__proto__` of `init` as a member', async () => {
    const endpoint = server()
    const members: unknown[] = []
    const fetch = instance({
      fetch: ((input, init) => {
        members.push(
          init && Object.getOwnPropertyDescriptor(init, '__proto__')?.value,
        )
        return endpoint.fetch(input, init)
      }) as typeof globalThis.fetch,
    }).mpp({ session: session({ expiry: 3600 }) }).fetch
    const init: RequestInit = JSON.parse('{ "__proto__": "proto" }')

    await fetch('http://mpp.test/proof', init)

    expect(members).toMatchInlineSnapshot(`
      [
        "proto",
        "proto",
        "proto",
        "proto",
      ]
    `)
  })

  test('sends a request of an `init` whose prototype is itself', async () => {
    const endpoint = server()
    const fetch = instance({ fetch: endpoint.fetch }).mpp({
      session: session({ expiry: 3600 }),
    }).fetch
    const init: RequestInit = new Proxy(
      { method: 'POST' },
      { getPrototypeOf: () => init },
    )

    await fetch('http://mpp.test/proof', init)

    expect(endpoint.requests.map((request) => request.method))
      .toMatchInlineSnapshot(`
      [
        "POST",
        "POST",
        "POST",
        "POST",
      ]
    `)
  })

  test('preserves the receiver of inherited SSE signal getters', async () => {
    class Options {
      #controller = new AbortController()
      get signal() {
        return this.#controller.signal
      }
    }
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response('data: hello\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    )
    const manager = instance({ fetch })
      .mpp({ session: session({ expiry: 3600 }) })
      .session()
    const stream = await manager.sse('https://mpp.test/stream', new Options())
    const chunks: string[] = []
    for await (const chunk of stream) chunks.push(chunk)
    expect(chunks).toEqual(['hello'])
    expect(fetch).toHaveBeenCalledOnce()
  })

  test('refuses malformed wire chain IDs without coercing attacker objects', async () => {
    const challenge = Challenge.from({
      id: 'malformed-chain',
      intent: 'session',
      method: 'tempo',
      realm: 'mpp.test',
      request: {
        amount: '10000',
        currency: '0x20c0000000000000000000000000000000000000',
        recipient: '0x00000000000000000000000000000000000000aa',
        unitType: 'request',
        suggestedDeposit: '5000000',
        methodDetails: {
          sessionProtocol: 'v2',
          chainId: { toString: null, valueOf: null },
        },
      },
    })
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        }),
      ),
    )
    const manager = instance({ fetch })
      .mpp({ session: session({ expiry: 3600 }) })
      .session()
    await expect(manager.fetch('https://mpp.test/paid')).rejects.toThrow(
      'Invalid session chain ID',
    )
    expect(fetch).toHaveBeenCalledOnce()
  })

  test.each([
    {
      body: () => new Blob(['upload']).stream(),
      name: 'ReadableStream',
    },
    {
      body: () =>
        (async function* () {
          yield await Promise.resolve(Bytes.fromString('upload'))
        })(),
      name: 'async generator',
    },
    {
      body: () => Stream.Readable.from([Bytes.fromString('upload')]),
      name: 'Node stream',
    },
    {
      body: () => {
        const shared = (async function* () {
          yield await Promise.resolve(Bytes.fromString('upload'))
        })()
        return { [Symbol.asyncIterator]: () => shared }
      },
      name: 'async iterable of one shared iterator',
    },
  ])(
    'refuses a charge before the access key signs for a $name body, which reads once',
    async (options) => {
      const endpoint = server({ amount: '1' })
      const methods: string[] = []
      const node = fill()
      const payer = instance({
        fetch: endpoint.fetch,
        transport: (parameters) => {
          const transport = node(parameters)
          return {
            ...transport,
            request: (request) => {
              methods.push(request.method)
              return transport.request(request)
            },
          } as typeof transport
        },
      }).mpp({ mode: 'push', session: session({ expiry: 3600 }) })

      const error = await payer
        .fetch('https://mpp.test/upload', {
          body: options.body() as unknown as ReadableStream,
          duplex: 'half',
          method: 'POST',
        } as RequestInit)
        .catch((error: unknown) => error)

      expect({ error, methods, paid: endpoint.credentials })
        .toMatchInlineSnapshot(`
          {
            "error": [TypeError: Unrepeatable body: the paid retry sends the body again, and a stream or an iterator reads once. Pass a string, a \`Blob\`, or a \`Request\`.],
            "methods": [],
            "paid": [
              false,
            ],
          }
        `)
    },
  )

  test('signs a charge for a `Blob` body that carries a `getReader` member, which reads again', async () => {
    const endpoint = server({ amount: '1' })
    const methods: string[] = []
    const node = fill()
    const payer = instance({
      fetch: endpoint.fetch,
      transport: (parameters) => {
        const transport = node(parameters)
        return {
          ...transport,
          request: (request) => {
            methods.push(request.method)
            return transport.request(request)
          },
        } as typeof transport
      },
    }).mpp({ mode: 'push', session: session({ expiry: 3600 }) })

    const error = await payer
      .fetch('https://mpp.test/upload', {
        body: Object.assign(new Blob(['upload']), { getReader: () => {} }),
        method: 'POST',
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect({
      refused: error instanceof TypeError,
      signed: methods.length > 0,
    }).toMatchInlineSnapshot(`
      {
        "refused": false,
        "signed": true,
      }
    `)
  })

  test('sends a request whose body is a stream to an endpoint that asks for no payment', async () => {
    const payer = instance({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        new Response(
          await new Request(input, init).text(),
        )) as typeof globalThis.fetch,
    }).mpp({ session: session({ expiry: 3600 }) })

    const response = await payer.fetch('https://mpp.test/upload', {
      body: new Blob(['upload']).stream(),
      duplex: 'half',
      method: 'POST',
    } as RequestInit)

    expect(await response.text()).toMatchInlineSnapshot(`"upload"`)
  })

  test('refuses a session offer before the access key signs for a request whose body reads once', async () => {
    const challenge = Challenge.fromMethod(Methods.session, {
      id: 'upload',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
        sessionProtocol: 'v2',
        suggestedDeposit: '5',
        unitType: 'request',
      },
    })
    const bodies: string[] = []
    const manager = instance({
      fetch: async (input, init) => {
        bodies.push(await new Request(input, init).text())
        return new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
          status: 402,
        })
      },
      transport: fill(),
    })
      .mpp({ session: session({ expiry: 3600 }) })
      .session()

    const error = await manager
      .fetch('https://mpp.test/upload', {
        body: Stream.Readable.from([
          Bytes.fromString('upload'),
        ]) as unknown as ReadableStream,
        duplex: 'half',
        method: 'POST',
      } as RequestInit)
      .catch((error: unknown) => error)

    expect({ bodies, error }).toMatchInlineSnapshot(`
      {
        "bodies": [
          "upload",
        ],
        "error": [TypeError: Unrepeatable body: the paid retry sends the body again, and a stream or an iterator reads once. Pass a string, a \`Blob\`, or a \`Request\`.],
      }
    `)
  })

  test('rejects a request whose body reads once with mpp.ChainError for a session offer on another chain', async () => {
    const challenge = Challenge.fromMethod(Methods.session, {
      id: 'upload',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 4217,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
        sessionProtocol: 'v2',
        suggestedDeposit: '5',
        unitType: 'request',
      },
    })
    const manager = instance({
      fetch: async (input, init) => {
        await new Request(input, init).text()
        return new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
          status: 402,
        })
      },
      transport: fill(),
    })
      .mpp({ session: session({ expiry: 3600 }) })
      .session()

    const error = await manager
      .fetch('https://mpp.test/upload', {
        body: Stream.Readable.from([
          Bytes.fromString('upload'),
        ]) as unknown as ReadableStream,
        duplex: 'half',
        method: 'POST',
      } as RequestInit)
      .catch((error: unknown) => error)

    expect((error as Error).name).toMatchInlineSnapshot(`"mpp.ChainError"`)
  })

  test('translates chain refusals raised during SSE iteration', async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(new Error('Chain ID not allowed: 4217.'))
        },
      },
      { highWaterMark: 0 },
    )
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(body, {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    )
    const manager = instance({ fetch })
      .mpp({ session: session({ expiry: 3600 }) })
      .session()
    const stream = await manager.sse('https://mpp.test/paid')
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(
      ChainError,
    )
  })

  test("rejects a request of a session manager whose deposit the access key's limit does not cover with mpp.LimitError", async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const methods: string[] = []
    const controller = new AbortController()
    // Whether the app aborts during the limit read, which the node then never answers.
    let leaving = false
    let registered = false
    // Whether the node fills no transaction, so Viem estimates it in place of the fill.
    let estimates = false
    // Whether the read of the access key fails.
    let unread = false
    // Registers the access key between the read of its limit and the read of the access key.
    let register: (() => void) | undefined
    let registering = Promise.resolve()
    // How many reads of the limit the node answers.
    let answers = Number.POSITIVE_INFINITY
    // Whether the access key registers right after the read of it.
    let registers = false
    let remaining = 20_000n
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(request: { method: string; params?: unknown }) {
          methods.push(request.method)
          if (request.method === 'eth_call') {
            if (leaving) {
              controller.abort(new Error('The user left the page.'))
              return new Promise(() => undefined)
            }
            const [call] = request.params as [{ data: Hex.Hex }]
            const { args, functionName } = decodeFunctionData({
              abi: Abis.accountKeychain,
              data: call.data,
            })
            if (functionName === 'getKey') {
              if (unread) throw new Error('The node answers no read.')
              await registering
              const held = registered
              if (registers) registered = true
              return encodeFunctionResult({
                abi: Abis.accountKeychain,
                functionName,
                result: {
                  enforceLimits: held,
                  expiry: 0n,
                  isRevoked: false,
                  keyId: held ? args[1] : zeroAddress,
                  signatureType: 0,
                },
              })
            }
            if (answers-- <= 0) throw new Error('The node answers no read.')
            const left = registered ? remaining : 0n
            register?.()
            return encodeFunctionResult({
              abi: Abis.accountKeychain,
              functionName: 'getRemainingLimitWithPeriod',
              result: [left, 0n],
            })
          }
          if (estimates) {
            if (request.method === 'eth_fillTransaction')
              throw Object.assign(new Error('Method not found'), {
                code: -32601,
              })
            if (request.method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            if (request.method !== 'eth_estimateGas') return '0x1'
          } else if (request.method !== 'eth_fillTransaction')
            throw new Error(`The node does not answer ${request.method}.`)
          // The node refuses the key authorization of an access key that it holds, so Viem fills
          // the transaction again without it.
          if (registered && methods.length === 1)
            throw Object.assign(
              new Error(
                'keychain validation failed: AccountKeychainError(KeyAlreadyExists(KeyAlreadyExists))',
              ),
              { code: -32003 },
            )
          throw new RpcRequestError({
            body: request,
            error: {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.accountKeychain,
                errorName: 'SpendingLimitExceeded',
              }),
              message: 'execution reverted',
            },
            url: 'http://127.0.0.1:9',
          })
        },
      },
      { retryCount: 0 },
    )
    const challenge = Challenge.fromMethod(Methods.session, {
      id: 'limit',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: token,
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
        sessionProtocol: 'v2',
        suggestedDeposit: '0.05',
        unitType: 'request',
      },
    })
    // oxlint-disable-next-line typescript/require-await
    const fetch = (async () =>
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      })) as typeof globalThis.fetch

    // Returns the error of a request with an access key whose limit names `limited`.
    const refusal = async (
      limited: Address.Address,
      limit = 1_000_000n,
      signal?: AbortSignal,
    ) => {
      methods.length = 0
      const error = await instance({ fetch, transport })
        .mpp({
          session: session({
            expiry: 3600,
            limits: [{ limit, token: limited }],
          }),
        })
        .session()
        .fetch('https://mpp.test/paid', signal ? { signal } : undefined)
        .catch((error: unknown) => error)
      return {
        amount: (error as LimitError).amount,
        cause: (error as Error).cause instanceof Error,
        limit: (error as LimitError).limit,
        message: (error as Error).message.split('\n')[0],
        methods: [...methods],
        name: (error as Error).name,
      }
    }

    // The endpoint suggests a deposit of 0.05. The chain holds no access key yet, so its whole signed
    // limit is left.
    const unheld = await refusal(token, 40_000n)
    // Without the read of the access key, a limit of 0 can be the one of an unheld access key.
    unread = true
    const unknown = await refusal(token, 40_000n)
    unread = false
    // Viem estimates the transaction that the node cannot fill, so the estimate refuses the deposit.
    estimates = true
    const estimated = await refusal(token, 40_000n)
    estimates = false
    // Another transaction registers the access key between the two reads.
    registering = new Promise((resolve) => {
      register = () => {
        register = undefined
        registered = true
        resolve()
      }
    })
    const raced = await refusal(token, 40_000n)
    registered = false
    // The chain holds no limit of a token that the access key's limits do not name.
    const unnamed = await refusal('0x20c000000000000000000000f37de3740adec032')
    // An earlier run registered the access key, and spent its limit down to 0.02.
    registered = true
    const spent = await refusal(token)
    // The node answers the first read of the spent limit only.
    remaining = 0n
    answers = 1
    const once = await refusal(token)
    answers = Number.POSITIVE_INFINITY
    // The access key registers and spends its limit after the read of it, before the one of its limit.
    registered = false
    registers = true
    const late = await refusal(token)
    registers = false
    // Another spend than the deposit exceeds the signed limit of an access key that the chain does not
    // hold, such as network fees.
    registered = false
    const covered = await refusal(token)
    registered = true
    leaving = true
    const aborted = await refusal(token, undefined, controller.signal)

    expect(aborted.message).toMatchInlineSnapshot(`"The user left the page."`)
    expect(unknown.name).toMatchInlineSnapshot(`"TransactionExecutionError"`)
    expect({
      covered: [covered.name, covered.limit],
      estimated: [estimated.name, estimated.limit],
      late: [late.name, late.limit],
      once: [once.name, once.limit],
      raced: [raced.name, raced.limit],
    }).toMatchInlineSnapshot(`
      {
        "covered": [
          "TransactionExecutionError",
          undefined,
        ],
        "estimated": [
          "mpp.LimitError",
          "0.04",
        ],
        "late": [
          "mpp.LimitError",
          "0",
        ],
        "once": [
          "mpp.LimitError",
          "0",
        ],
        "raced": [
          "mpp.LimitError",
          "0.02",
        ],
      }
    `)
    expect({ spent, unheld, unnamed }).toMatchInlineSnapshot(`
      {
        "spent": {
          "amount": "0.05",
          "cause": true,
          "limit": "0.02",
          "message": "The deposit of 0.05 exceeds the access key's limit of 0.02 left for token 0x20C0000000000000000000000000000000000000. Sign in with an access key whose limit covers the deposit.",
          "methods": [
            "eth_fillTransaction",
            "eth_fillTransaction",
            "eth_call",
            "eth_call",
          ],
          "name": "mpp.LimitError",
        },
        "unheld": {
          "amount": "0.05",
          "cause": true,
          "limit": "0.04",
          "message": "The deposit of 0.05 exceeds the access key's limit of 0.04 left for token 0x20C0000000000000000000000000000000000000. Sign in with an access key whose limit covers the deposit.",
          "methods": [
            "eth_fillTransaction",
            "eth_call",
            "eth_call",
          ],
          "name": "mpp.LimitError",
        },
        "unnamed": {
          "amount": "0.05",
          "cause": true,
          "limit": undefined,
          "message": "The deposit is in token 0x20C0000000000000000000000000000000000000, of which the access key holds no limit that a deposit spends. Sign in with an access key whose limits name the token.",
          "methods": [
            "eth_fillTransaction",
            "eth_call",
            "eth_call",
          ],
          "name": "mpp.LimitError",
        },
      }
    `)
  })

  test('rejects the iteration of a stream with mpp.BalanceError for an automatic top-up whose deposit the node refuses for the balance', async () => {
    const held = session({ expiry: 3600 })
    const chainId = 42431
    const escrow = Tip1034.Precompile.Protocol.tip20ChannelEscrow
    const token = '0x20c0000000000000000000000000000000000000'
    const descriptor = {
      authorizedSigner: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: held.accessKey!.privateKey! }),
      ),
      expiringNonceHash: Bytes.toHex(Bytes.random(32)),
      operator: '0x0000000000000000000000000000000000000000',
      payee: '0x00000000000000000000000000000000000000aa',
      payer: held.accessKey!.account,
      salt: Bytes.toHex(Bytes.random(32)),
      token,
    } as const
    const channelId = Tip1034.Precompile.Channel.computeId({
      ...descriptor,
      chainId,
      escrow,
    })
    const channelStore = Tip1034.Client.createChannelStore()
    await channelStore.set({
      chainId,
      channelId,
      cumulativeAmount: 0n,
      deposit: 10_000_000n,
      descriptor,
      escrow,
      opened: true,
      origin: 'https://mpp.test',
    })
    const challenge = Challenge.fromMethod(Methods.session, {
      id: 'stream',
      realm: 'mpp.test',
      request: {
        amount: '1',
        chainId,
        currency: token,
        decimals: 6,
        recipient: descriptor.payee,
        sessionProtocol: 'v2',
        unitType: 'chunk',
      },
    })
    // The endpoint asks for a voucher above the channel's deposit, so the manager tops it up.
    // oxlint-disable-next-line typescript/require-await
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!new Request(input, init).headers.has('authorization'))
        return new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
          status: 402,
        })
      return new Response(
        Tip1034.Precompile.Protocol.formatNeedVoucherEvent({
          acceptedCumulative: '0',
          channelId,
          deposit: '10000000',
          requiredCumulative: '20000000',
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as typeof globalThis.fetch
    // The node refuses the top-up's fill: the account holds 0.25 of the 10 that it deposits.
    const methods: string[] = []
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(request: { method: string }) {
          methods.push(request.method)
          if (request.method !== 'eth_fillTransaction')
            throw new Error(`The node does not answer ${request.method}.`)
          throw new RpcRequestError({
            body: request,
            error: {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.tip20,
                args: [250_000n, 10_000_000n, token],
                errorName: 'InsufficientBalance',
              }),
              message: 'execution reverted',
            },
            url: 'http://127.0.0.1:9',
          })
        },
      },
      { retryCount: 0 },
    )
    const manager = instance({ fetch, transport })
      .mpp({ session: held })
      .session({ channelStore })

    const stream = await manager.sse('https://mpp.test/stream')
    const error = await stream[Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error)

    expect({
      amount: (error as BalanceError).amount,
      error: error instanceof BalanceError,
      methods,
    }).toMatchInlineSnapshot(`
      {
        "amount": "9.75",
        "error": true,
        "methods": [
          "eth_fillTransaction",
        ],
      }
    `)
  })

  test('rejects the iteration of a stream with Accounts.AccessKeyRequiredError for an automatic top-up that the node refuses for an expired access key', async () => {
    const held = session({ expiry: 3600 })
    const chainId = 42431
    const escrow = Tip1034.Precompile.Protocol.tip20ChannelEscrow
    const token = '0x20c0000000000000000000000000000000000000'
    const descriptor = {
      authorizedSigner: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: held.accessKey!.privateKey! }),
      ),
      expiringNonceHash: Bytes.toHex(Bytes.random(32)),
      operator: '0x0000000000000000000000000000000000000000',
      payee: '0x00000000000000000000000000000000000000aa',
      payer: held.accessKey!.account,
      salt: Bytes.toHex(Bytes.random(32)),
      token,
    } as const
    const channelId = Tip1034.Precompile.Channel.computeId({
      ...descriptor,
      chainId,
      escrow,
    })
    const channelStore = Tip1034.Client.createChannelStore()
    await channelStore.set({
      chainId,
      channelId,
      cumulativeAmount: 0n,
      deposit: 10_000_000n,
      descriptor,
      escrow,
      opened: true,
      origin: 'https://mpp.test',
    })
    const challenge = Challenge.fromMethod(Methods.session, {
      id: 'stream',
      realm: 'mpp.test',
      request: {
        amount: '1',
        chainId,
        currency: token,
        decimals: 6,
        recipient: descriptor.payee,
        sessionProtocol: 'v2',
        unitType: 'chunk',
      },
    })
    // The endpoint asks for a voucher above the channel's deposit, so the manager tops it up.
    // oxlint-disable-next-line typescript/require-await
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!new Request(input, init).headers.has('authorization'))
        return new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
          status: 402,
        })
      return new Response(
        Tip1034.Precompile.Protocol.formatNeedVoucherEvent({
          acceptedCumulative: '0',
          channelId,
          deposit: '10000000',
          requiredCumulative: '20000000',
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as typeof globalThis.fetch
    // The node refuses each call of the access key, since it expired on the chain.
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(request: { method: string }) {
          throw new RpcRequestError({
            body: request,
            error: {
              code: -32003,
              message:
                'keychain validation failed: AccountKeychainError(KeyExpired(KeyExpired))',
            },
            url: 'http://127.0.0.1:9',
          })
        },
      },
      { retryCount: 0 },
    )
    const manager = instance({ fetch, transport })
      .mpp({ session: held })
      .session({ channelStore })

    const stream = await manager.sse('https://mpp.test/stream')
    const error = await stream[Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error)

    expect((error as Error).name).toMatchInlineSnapshot(
      `"Accounts.AccessKeyRequiredError"`,
    )
  })

  test("reads only the fixed session's active registration mark from the store of `backend({ store })` without the `viem` plugin", async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      getItem: (key) => {
        reads.push(key)
        return memory.getItem(key)
      },
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [backend({ store }), mpp()],
      url: 'http://127.0.0.1:9',
    })

    const owner = Secp256k1.randomPrivateKey()
    const fixed = Session.from({
      ...session({ expiry: 3600, owner }),
      accessKeys: [session({ chainId: 4217, expiry: 3600, owner }).accessKey!],
    })

    await accounts.mpp({ session: fixed }).fetch('data:text/plain,fortune')

    expect(reads.map((key) => key.split(',')[0])).toMatchInlineSnapshot(`
      [
        "tempo-id:registered:[42431",
      ]
    `)
  })

  test('rejects a payment of a fixed session whose access key expired with Accounts.SignedOutError, before any request', async () => {
    const accounts = instance()

    // Nothing listens at the URL, so a request that the payer sends rejects with a network error.
    const error = await accounts
      .mpp({ session: session({ expiry: -60 }) })
      .fetch('http://127.0.0.1:9/fortune')
      .catch((error: unknown) => error)

    expect({
      message: (error as Error).message,
      name: (error as Error).name,
    }).toMatchInlineSnapshot(`
      {
        "message": "The client's account is signed out. Sign in before sending.",
        "name": "Accounts.SignedOutError",
      }
    `)
  })

  test("rejects a charge of the instance's session whose access key on the chain expired with Accounts.AccessKeyRequiredError, before any request, while an access key on another chain holds", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    await store.setItem(name, {
      state: {
        session: Session.from({
          ...session({ expiry: -60, owner }),
          accessKeys: [
            session({ chainId: 4217, expiry: 3600, owner }).accessKey!,
          ],
        }),
      },
      version: 0,
    })
    const accounts = instance({ store })

    // Nothing listens at the URL, so a request that the payer sends rejects with a network error.
    const error = await accounts
      .fetch('http://127.0.0.1:9/fortune')
      .catch((error: unknown) => error)
    const held = await accounts.session.get()

    expect({
      error: (error as Error).name,
      signedIn: held !== undefined,
    }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.AccessKeyRequiredError",
        "signedIn": true,
      }
    `)
  })

  test('pays with the stored session in a session manager of a new instance, without a read of the session first', async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const accounts = instance({ store })

    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await (async () =>
      accounts.mpp.session().fetch('http://127.0.0.1:9/content'))().catch(
      (error: unknown) => error,
    )

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
  })

  test.each(['default', 'explicit'] as const)(
    'adopts a session saved before a %s payer joins an earlier hydration',
    async (plugin) => {
      const memory = Store.memory()
      const started = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const store = Store.from({
        getItem: async (key) => {
          const snapshot = await memory.getItem(key)
          if (key === name) {
            started.resolve()
            await gate.promise
          }
          return snapshot
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      })
      const accounts =
        plugin === 'explicit'
          ? instance({ store })
          : DefaultAccounts.create({
              chain: 42431,
              clientId: 'https://app.example.com',
              store,
              url: 'http://127.0.0.1:9',
            })

      const first = accounts
        .fetch('data:text/plain,first')
        .catch((error: Error) => error.name)
      await started.promise
      await memory.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const second = accounts.fetch('data:text/plain,second')
      gate.resolve()

      expect(await first).toMatchInlineSnapshot(`"Accounts.SignedOutError"`)
      expect(await (await second).text()).toMatchInlineSnapshot(`"second"`)
    },
  )

  test('reads the session only at load and under the lock when the first payment finds an expired access key', async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      getItem: (key) => {
        if (key === name) reads.push(key)
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value, options) => memory.setItem(key, value, options),
    })
    await store.setItem(name, {
      state: { session: session({ expiry: -60 }) },
      version: 0,
    })
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      store,
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect(reads.length).toMatchInlineSnapshot(`2`)
  })

  test('reads the stored session once before the first request of a session manager of a new instance', async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      getItem: (key) => {
        if (key === name) reads.push(key)
        return memory.getItem(key)
      },
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const accounts = instance({ store })

    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    await accounts.mpp
      .session()
      .fetch('http://127.0.0.1:9/content')
      .catch(() => undefined)

    expect(reads.length).toMatchInlineSnapshot(`1`)
  })

  test('reads no stored session before a charge of an instance on a `local` store with `connect`, such as `Store.memory` or `Store.durableObject`', async () => {
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      getItem: (key) => {
        if (key === name) reads.push(key)
        return memory.getItem(key)
      },
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch, store })
    await accounts.session.get()
    reads.length = 0

    // Nothing listens at the chain's URL, so the charge rejects after the access key signs.
    await accounts.fetch('http://mpp.test/proof').catch(() => undefined)

    expect({
      credentials: endpoint.credentials.slice(0, 2),
      reads: reads.length,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
          true,
        ],
        "reads": 0,
      }
    `)
  })

  test('refuses a charge with Accounts.SignedOutError, before the access key signs, once another instance on the same `local` store with `connect` signs out during the wait for its 402', async () => {
    const store = Store.memory()
    const endpoint = server()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const second = instance({ store })
    const first = instance({
      fetch: async (input, init) => {
        if (endpoint.credentials.length === 0)
          await second.signOut().catch(() => undefined)
        return endpoint.fetch(input, init)
      },
      store,
    })
    await Promise.all([first.session.get(), second.session.get()])

    const error = await first
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('refuses the first charge of `fetch` of a new instance with Accounts.SignedOutError, before the access key signs, once another instance on the store signs out during the wait for its 402', async () => {
    // Processes share the store, as they share `Store.redis`.
    const store = Store.from({ ...Store.memory(), local: false })
    const endpoint = server()
    // Another process on the same entries, whose messages never reach the first instance.
    const second = instance({
      store: Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await second.session.get()
    // The sign-out lands after the first instance loaded its session and sent its request.
    const first = instance({
      fetch: async (input, init) => {
        if (endpoint.credentials.length === 0)
          await second.signOut().catch(() => undefined)
        return endpoint.fetch(input, init)
      },
      store,
    })

    const error = await first
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('refuses a later charge of `fetch` of a new instance with Accounts.SignedOutError, before the access key signs, once another instance on the store signs out after a first request that the endpoint served without a charge', async () => {
    // Processes share the store, as they share `Store.redis`.
    const store = Store.from({ ...Store.memory(), local: false })
    const endpoint = server()
    const second = instance({
      store: Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await second.session.get()
    // The endpoint serves the first request free, so no charge of it reads the store.
    const statuses: number[] = []
    const first = instance({
      fetch: async (input, init) => {
        if (statuses.length === 0) return new Response('free')
        return endpoint.fetch(input, init)
      },
      store,
    })
    statuses.push((await first.fetch('http://mpp.test/proof')).status)

    // Nothing listens at Tempo ID's URL, so the revocation fails, but the sign-out empties the store.
    await second.signOut().catch(() => undefined)
    const error = await first
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      credentials: endpoint.credentials,
      error,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "statuses": [
          200,
        ],
      }
    `)
  })

  test('refuses the first request of a session manager created before the restore with Accounts.SignedOutError once another instance on the store signs out', async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const first = instance({ store })
    const second = instance({ store })
    const manager = first.mpp.session()
    await Promise.all([first.session.get(), second.session.get()])

    // Nothing listens at Tempo ID's URL, so the revocation fails, but the sign-out empties the store.
    await second.signOut().catch(() => undefined)
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test('refuses a payment of an instance without a store outside a browser with Accounts.SignedOutError that names the `session` override, before any request', async () => {
    const accounts = DefaultAccounts.create({ clientId: 'https://app.example' })

    const error = await accounts
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The instance keeps no session without a \`store\` outside a browser. Pass the sign-in's session as \`session\`, or create the instance with a \`store\`.]`,
    )
  })

  test('refuses each request of a session manager of an instance without a stored session with Accounts.SignedOutError, before any request', async () => {
    const accounts = instance({ store: Store.memory() })

    const error = await (async () =>
      accounts.mpp.session().fetch('http://127.0.0.1:9/content'))().catch(
      (error: unknown) => error,
    )

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test('refuses a session manager of a fixed session whose access key expired with Accounts.SignedOutError', () => {
    const accounts = instance()

    const error = (() => {
      try {
        accounts.mpp({ session: session({ expiry: -60 }) }).session()
        return undefined
      } catch (error) {
        return error
      }
    })()

    expect((error as Error | undefined)?.name).toMatchInlineSnapshot(
      `"Accounts.SignedOutError"`,
    )
  })

  test('refuses each request of a session manager of a fixed session with Accounts.SignedOutError, before any request, once its access key expires', async () => {
    const accounts = instance()
    const manager = accounts.mpp({ session: session({ expiry: 2 }) }).session()

    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    await expect
      .poll(
        async () =>
          (
            (await manager
              .fetch('http://127.0.0.1:9/content')
              .catch((error: unknown) => error)) as Error
          ).name,
        { timeout: 4_000 },
      )
      .toBe('Accounts.SignedOutError')
  })

  test('refuses each request of a session manager with Accounts.SignedOutError, before any request, once the sign-out ends its access key', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    await accounts.signOut()
    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const signedOut = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(signedOut).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test.each(['expiry', 'signOut'] as const)(
    'signs no voucher that the endpoint of a stream requests during `close`, and closes the stream with code 3008, once the session ends by %s',
    async (kind) => {
      const held = session({ expiry: kind === 'expiry' ? 2 : 3600 })
      const peer = await stream(held.accessKey!)
      const store = Store.memory()
      const accounts = instance({ store })
      const parameters = { channelStore: peer.channelStore }
      const manager = await (async () => {
        if (kind === 'expiry')
          return accounts.mpp({ session: held }).session(parameters)
        await store.setItem(name, { state: { session: held }, version: 0 })
        await accounts.session.get()
        return accounts.mpp.session(parameters)
      })()
      const socket = manager.ws(`${peer.url.replace('http', 'ws')}/stream`)
      await expect.poll(() => peer.frames.length).toBe(1)
      peer.receipt('1000000')
      await socket

      if (kind === 'signOut') await accounts.signOut()
      const closed = manager.close().catch((error: unknown) => error)
      await expect
        .poll(() => peer.frames.at(-1))
        .toBe('{"mpp":"payment-close-request"}')
      if (kind === 'expiry')
        await expect
          .poll(() => AccessKey.expired(held.accessKey!), { timeout: 4_000 })
          .toBe(true)
      // The endpoint holds its close-ready frame, so the `close` waits, and requests a larger voucher.
      peer.needVoucher({ accepted: '1000000', required: '2000000' })
      await expect.poll(() => peer.closes.length).toBe(1)

      expect({
        closes: peer.closes,
        frames: peer.frames.map((frame) => JSON.parse(frame).mpp),
      }).toMatchInlineSnapshot(`
        {
          "closes": [
            3008,
          ],
          "frames": [
            "authorization",
            "payment-close-request",
          ],
        }
      `)
      expect(await closed).toMatchInlineSnapshot(
        `[Error: The client's account is signed out. Sign in before sending.]`,
      )
    },
    10_000,
  )

  test.each(['expiry', 'signOut'] as const)(
    'signs neither the final voucher of `close` nor a voucher that an SSE stream requests during `close` while the stream reads, and signs the final voucher once no read is in progress, after the session ends by %s',
    async (kind) => {
      const held = session({ expiry: kind === 'expiry' ? 2 : 3600 })
      const { challenge, channelId, channelStore } = await channel(
        held.accessKey!,
      )
      // The endpoint records the action of each credential. It streams the body that the test writes,
      // and holds its response to each credential of `close` until the test releases it.
      const actions: string[] = []
      const body =
        Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
      const released = Promise.withResolvers<void>()
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        if (!request.headers.has('authorization'))
          return new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
            status: 402,
          })
        const { action } = Credential.fromRequest<{ action: string }>(
          request,
        ).payload
        actions.push(action)
        if (action === 'close') await released.promise
        if (request.method === 'POST') return new Response(null)
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => body.resolve(controller),
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        )
      }) as typeof globalThis.fetch
      const store = Store.memory()
      const accounts = instance({ fetch, store })
      const parameters = { channelStore }
      const manager = await (async () => {
        if (kind === 'expiry')
          return accounts.mpp({ session: held }).session(parameters)
        await store.setItem(name, { state: { session: held }, version: 0 })
        await accounts.session.get()
        return accounts.mpp.session(parameters)
      })()
      const stream = await manager.sse('https://mpp.test/stream')
      // The stream reads while the session ends and `close` runs.
      const read = stream[Symbol.asyncIterator]()
        .next()
        .catch((error: unknown) => error)

      if (kind === 'signOut') await accounts.signOut()
      if (kind === 'expiry')
        await expect
          .poll(() => AccessKey.expired(held.accessKey!), { timeout: 4_000 })
          .toBe(true)
      const settled: unknown[] = []
      const closed = manager
        .close()
        .catch((error: unknown) => error)
        .then((result) => settled.push(result))
      // The `close` settles, or its credential reaches the endpoint, which holds its response.
      await expect
        .poll(
          () => settled.length + actions.filter((a) => a === 'close').length,
        )
        .toBe(1)
      // The endpoint requests a larger voucher, then ends the stream.
      const controller = await body.promise
      controller.enqueue(
        new TextEncoder().encode(
          Tip1034.Precompile.Protocol.formatNeedVoucherEvent({
            acceptedCumulative: '1000000',
            channelId,
            deposit: '10000000',
            requiredCumulative: '2000000',
          }),
        ),
      )
      controller.close()
      const result = await read
      released.resolve()
      await closed
      // No read of the stream is in progress, so `close` signs its final voucher.
      const reclosed = await manager.close().catch((error: unknown) => error)

      expect({ actions, closed: settled[0], read: result, reclosed })
        .toMatchInlineSnapshot(`
          {
            "actions": [
              "voucher",
              "close",
            ],
            "closed": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
            "read": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
            "reclosed": undefined,
          }
        `)
    },
    10_000,
  )

  test.each(['page', 'worker'] as const)(
    "signs no voucher that an open SSE stream of a session manager requests after another tab's sign-out, in a %s",
    async (kind) => {
      const result = await tabs(kind, [
        'const heard = new Promise((resolve) => {',
        "  if (kind === 'page') return resolve()",
        '  second.session.status.subscribe(() => {',
        "    if (second.session.status.get().status === 'signedOut') resolve()",
        '  })',
        '})',
        'const { controller, next } = await open()',
        'await first.signOut()',
        'await heard',
        "needVoucher(controller, '2000000')",
        'controller.close()',
        'const error = await next',
        'finish({ actions, error, status: second.session.status.get().status })',
      ])

      expect(result).toMatchInlineSnapshot(`
        {
          "actions": [
            "voucher",
          ],
          "error": "Accounts.SignedOutError",
          "status": "signedOut",
        }
      `)
    },
  )

  test("runs the plugins' `afterSignIn` hooks for another tab's sign-in that a voucher of an SSE stream finds, in a page without `BroadcastChannel`", async () => {
    const result = await tabs('page', [
      'const { controller, next } = await open()',
      "await save({ ...held, user: { email: 'other@example.com', id: 'user_2' } })",
      "needVoucher(controller, '2000000')",
      'controller.close()',
      'const error = await next',
      'finish({ actions, error, signIns, user: second.session.status.get().session.user.id })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "actions": [
          "voucher",
        ],
        "error": "Accounts.SignedOutError",
        "signIns": [
          "user_2",
        ],
        "user": "user_2",
      }
    `)
  })

  test('reads the store once for a request of a session manager and once for each voucher of its SSE stream, in a page without `BroadcastChannel`', async () => {
    const result = await tabs('page', [
      'reads.length = 0',
      'const { controller, next } = await open()',
      'const request = reads.length',
      "needVoucher(controller, '2000000')",
      "needVoucher(controller, '3000000')",
      "controller.enqueue(new TextEncoder().encode('data: chunk\\n\\n'))",
      'const error = await next',
      'finish({ actions, error, reads: { request, stream: reads.length - request } })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "actions": [
          "voucher",
          "voucher",
          "voucher",
        ],
        "error": null,
        "reads": {
          "request": 1,
          "stream": 2,
        },
      }
    `)
  })

  test.each(['request', 'voucher'] as const)(
    "signs nothing for a %s of a session manager when another read adopts another tab's later tokens before that tab's sign-out, in a page without `BroadcastChannel`",
    async (kind) => {
      const result = await tabs('page', [
        `const stream = ${JSON.stringify(kind)} === 'voucher' ? await open() : undefined`,
        "await save({ ...held, accessToken: 'later', expiresAt: held.expiresAt + 1 })",
        'const adoption = gate()',
        'const reading = gate()',
        "const adopting = second.viem.signMessage({ message: 'hello' })",
        'await adoption.started.promise',
        "const pending = stream?.next ?? manager.fetch('https://mpp.test/paid').then(() => null, (error) => error.name)",
        'if (stream) {',
        "  needVoucher(stream.controller, '2000000')",
        '  stream.controller.close()',
        '}',
        'await reading.started.promise',
        'adoption.release.resolve()',
        'await adopting',
        'const token = second.session.status.get().session.accessToken',
        'await memory.removeItem(name)',
        'reading.release.resolve()',
        'const error = await pending',
        'finish({ actions, error, status: second.session.status.get().status, token })',
      ])

      if (kind === 'request')
        expect(result).toMatchInlineSnapshot(`
        {
          "actions": [],
          "error": "Accounts.SignedOutError",
          "status": "signedOut",
          "token": "later",
        }
      `)
      else
        expect(result).toMatchInlineSnapshot(`
        {
          "actions": [
            "voucher",
          ],
          "error": "Accounts.SignedOutError",
          "status": "signedOut",
          "token": "later",
        }
      `)
    },
  )

  test("rejects an SSE stream with its signal's reason, and settles the channel at `close`, while a store read stalls in a page without `BroadcastChannel`", async () => {
    const result = await tabs('page', [
      'const abort = new AbortController()',
      'const { controller, next } = await open({ signal: abort.signal })',
      '// No read of the voucher or of `close` completes.',
      'const reading = [gate(), gate()][0].started.promise',
      "needVoucher(controller, '2000000')",
      'await reading',
      '// The voucher of the stream still waits for its read while `close` signs.',
      'await manager.close()',
      'const closed = [...actions]',
      "abort.abort(Object.assign(new Error('The user left.'), { name: 'LeftError' }))",
      'const error = await next',
      'finish({ actions, closed, error })',
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "actions": [
          "voucher",
          "close",
        ],
        "closed": [
          "voucher",
          "close",
        ],
        "error": "LeftError",
      }
    `)
  })

  test('signs neither the final voucher of `close` nor a credential for the challenge that a request receives during `close` while the request is in progress, and signs the final voucher once no request is in progress, after a sign-out', async () => {
    const held = session({ expiry: 3600 })
    const { challenge, channelStore, next } = await channel(held.accessKey!)
    // The endpoint records the action of each credential. It holds the second paid request, and its
    // response to each credential of `close`, until the test releases them.
    const actions: string[] = []
    const released = {
      close: Promise.withResolvers<void>(),
      request: Promise.withResolvers<void>(),
    }
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (!request.headers.has('authorization'))
        return new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
          status: 402,
        })
      const { action } = Credential.fromRequest<{ action: string }>(
        request,
      ).payload
      actions.push(action)
      if (action === 'close') await released.close.promise
      if (actions.length !== 2) return new Response(null)
      // The endpoint refuses the second paid request with a new challenge.
      await released.request.promise
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(next) },
        status: 402,
      })
    }) as typeof globalThis.fetch
    const store = Store.memory()
    const accounts = instance({ fetch, store, transport: fill() })
    await store.setItem(name, { state: { session: held }, version: 0 })
    await accounts.session.get()
    const manager = accounts.mpp.session({ channelStore })
    await manager.fetch('https://mpp.test/content')
    // The second paid request is in progress while the session ends and `close` runs.
    const requested = manager
      .fetch('https://mpp.test/content')
      .catch((error: unknown) => error)
    await expect.poll(() => actions.length).toBe(2)

    await accounts.signOut()
    const settled: unknown[] = []
    const closed = manager
      .close()
      .catch((error: unknown) => error)
      .then((result) => settled.push(result))
    // The `close` settles, or its credential reaches the endpoint, which holds its response.
    await expect
      .poll(() => settled.length + actions.filter((a) => a === 'close').length)
      .toBe(1)
    released.request.resolve()
    const result = await requested
    released.close.resolve()
    await closed
    // No request is in progress, so `close` signs its final voucher.
    const reclosed = await manager.close().catch((error: unknown) => error)

    expect({
      actions,
      closed: settled[0],
      reclosed,
      requested: result instanceof Response ? result.status : result,
    }).toMatchInlineSnapshot(`
      {
        "actions": [
          "voucher",
          "voucher",
          "close",
        ],
        "closed": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "reclosed": undefined,
        "requested": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('registers a `message` listener of a stream once per phase, and removes it, on the WebSocket of a session manager', async () => {
    const held = session({ expiry: 3600 })
    const peer = await stream(held.accessKey!)
    const sockets: WebSocket[] = []
    const manager = instance()
      .mpp({ session: held })
      .session({
        channelStore: peer.channelStore,
        // Records each socket of the manager.
        webSocket: class extends WebSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols)
            sockets.push(this)
          }
        },
      })
    const opened = manager.ws(`${peer.url.replace('http', 'ws')}/stream`)
    await expect.poll(() => peer.frames.length).toBe(1)
    peer.receipt('1000000')
    await opened
    const socket = sockets[0]!
    const delivered: number[] = []
    const received: string[] = []
    const listener = () => received.push(`frame ${delivered.length}`)
    socket.addEventListener('message', () => delivered.push(delivered.length))

    socket.addEventListener('message', listener)
    socket.addEventListener('message', listener)
    socket.addEventListener('message', listener, { capture: true })
    peer.receipt('1000000')
    await expect.poll(() => delivered.length).toBe(1)
    socket.removeEventListener('message', listener)
    peer.receipt('1000000')
    await expect.poll(() => delivered.length).toBe(2)
    socket.removeEventListener('message', listener, { capture: true })
    peer.receipt('1000000')
    await expect.poll(() => delivered.length).toBe(3)

    expect(received).toMatchInlineSnapshot(`
      [
        "frame 1",
        "frame 1",
        "frame 2",
      ]
    `)
  })

  test('keeps a session manager paying with its access key once the same user signs in with another access key', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600, owner }) },
      version: 0,
    })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    // A limit's renewal commits a new access key of the same user and Tempo Account.
    await accounts.renew.commit(session({ expiry: 3600, owner }))
    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
  })

  test('requires the original active Tempo Account and chain when a payment retries', () => {
    const owner = Secp256k1.randomPrivateKey()
    const started = session({ expiry: 3600, owner })
    const parked = [started.accessKey!]
    const switched = Session.from({
      ...session({ chainId: 4217, expiry: 3600 }),
      accessKeys: parked,
    })
    const otherChain = session({ chainId: 4217, expiry: 3600, owner })
    const otherAccount = session({ expiry: 3600 })
    const renewed = session({ expiry: 3600, owner })

    expect(Payer.active(switched, started)).toBe(false)
    expect(Payer.active(otherChain, started)).toBe(false)
    expect(Payer.active(otherAccount, started)).toBe(false)
    expect(Payer.active(renewed, started)).toBe(true)
  })

  test('identifies a request only with tokens of the user and the resource that it started with', () => {
    const owner = Secp256k1.randomPrivateKey()
    const started = resourceSession({ id: 'first', owner })
    const resource = 'https://other.example/mcp'

    expect({
      anotherResource: Payer.identifies(
        resourceSession({ id: 'second', owner, resource }),
        started,
      ),
      anotherUser: Payer.identifies(
        {
          ...resourceSession({ id: 'second', owner }),
          user: { email: 'other@example.com', id: 'user_2' },
        },
        started,
      ),
      refreshed: Payer.identifies(
        resourceSession({ id: 'second', owner }),
        started,
      ),
      signedOut: Payer.identifies(undefined, started),
    }).toMatchInlineSnapshot(`
      {
        "anotherResource": false,
        "anotherUser": false,
        "refreshed": true,
        "signedOut": false,
      }
    `)
  })

  test('keeps a session manager paying with its access key once a chain switch moves the access key to `accessKeys`', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const held = session({ expiry: 3600 })
    await store.setItem(name, { state: { session: held }, version: 0 })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    // A switch to a chain without an access key commits the session with its access key in
    // `accessKeys`.
    const { accessKey, ...rest } = held
    await accounts.renew.commit(
      Session.from({ ...rest, accessKeys: [accessKey!] }),
    )
    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
  })

  test('keeps a session manager paying with its access key once a renewal drops a parked access key of another Tempo Account', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const owner = Secp256k1.randomPrivateKey()
    const held = session({ expiry: 3600, owner })
    const parked = session({ expiry: 3600 }).accessKey!
    await store.setItem(name, {
      state: { session: Session.from({ ...held, accessKeys: [parked] }) },
      version: 0,
    })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    // A renewal commits only its own access key, of the same Tempo Account.
    await accounts.renew.commit(session({ expiry: 3600, owner }))
    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
  })

  test('refuses each request of a session manager with Accounts.SignedOutError once later sessions drop its Tempo Account over several changes', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const held = session({ expiry: 3600 })
    await store.setItem(name, { state: { session: held }, version: 0 })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    // A switch to a chain of another Tempo Account parks the manager's access key, then a sign-in
    // of that other Tempo Account drops it.
    const other = Secp256k1.randomPrivateKey()
    await accounts.renew.commit(
      Session.from({
        ...session({ expiry: 3600, owner: other }),
        accessKeys: [held.accessKey!],
      }),
    )
    await accounts.renew.commit(session({ expiry: 3600, owner: other }))
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Accounts.SignedOutError)
  })

  test('keeps a session manager paying with its access key once a switch parks it and a renewal of its Tempo Account follows', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const owner = Secp256k1.randomPrivateKey()
    const held = session({ expiry: 3600, owner })
    await store.setItem(name, { state: { session: held }, version: 0 })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    // A switch to a chain of another Tempo Account parks the manager's access key, then a renewal
    // of the manager's Tempo Account follows.
    await accounts.renew.commit(
      Session.from({
        ...session({ expiry: 3600 }),
        accessKeys: [held.accessKey!],
      }),
    )
    await accounts.renew.commit(session({ expiry: 3600, owner }))
    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
  })

  test('refuses each request of a session manager with Accounts.SignedOutError once the same user signs in again after the sign-out', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600, owner }) },
      version: 0,
    })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    await accounts.signOut()
    await accounts.renew.commit(session({ expiry: 3600, owner }))
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test('refuses each request of a session manager with Accounts.SignedOutError, before any request, once its access key expires', async () => {
    const store = Store.memory()
    const accounts = instance({ store })
    await store.setItem(name, {
      state: { session: session({ expiry: 2 }) },
      version: 0,
    })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    await expect
      .poll(
        async () =>
          (
            (await manager
              .fetch('http://127.0.0.1:9/content')
              .catch((error: unknown) => error)) as Error
          ).name,
        { timeout: 4_000 },
      )
      .toBe('Accounts.SignedOutError')
  })

  test('refuses a payment with Accounts.SignedOutError, before the access key signs, once another instance on the store signs out', async () => {
    // Processes share the store, as they share `Store.redis`.
    const store = Store.from({ ...Store.memory(), local: false })
    const endpoint = server()
    const first = instance({ fetch: endpoint.fetch, store })
    // Another process on the same entries, whose messages never reach the first instance.
    const second = instance({
      store: Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await Promise.all([first.session.get(), second.session.get()])

    // Nothing listens at Tempo ID's URL, so the revocation fails, but the sign-out empties the store.
    await second.signOut().catch(() => undefined)
    const error = await first
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('pays a charge with the session that another instance on the store signs in after a payment found no session', async () => {
    // Processes share the store, as they share `Store.redis`, without messages between them.
    const store = Store.memory()
    const endpoint = server()
    const accounts = instance({
      fetch: endpoint.fetch,
      store: Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    })
    // The first payment loads the store, which holds no session yet.
    const refused = await accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    // Another process signs in, which writes its session to the store.
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    // The endpoint reaches no chain, so it refuses each credential. A credential shows the payment.
    const error = await accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      credentials: endpoint.credentials.slice(0, 2),
      error: error instanceof Accounts.SignedOutError,
      refused,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
          true,
        ],
        "error": false,
        "refused": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test.each(['accepted', 'overlapped', 'own', 'refused', 'stream'] as const)(
    'checks access key registration once for an accepted session open and never for a refusal (%s)',
    async (outcome) => {
      const held = session({ expiry: 3600 })
      const { challenge } = await channel(held.accessKey!)
      // The endpoint broadcasts the transaction of the credential that opens the channel, which
      // registers the access key, before it answers.
      let registered = false
      let unpaid = false
      // Starts another request while the endpoint holds the paid one.
      let overlap: (() => Promise<unknown>) | undefined
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        if (unpaid) return new Response(null)
        if (!request.headers.has('authorization'))
          return new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
            status: 402,
          })
        const { payload } = Credential.fromRequest<{ action: string }>(request)
        if (outcome === 'refused') return new Response(null, { status: 403 })
        if (outcome === 'stream')
          return new Response('data: refused\n\n', {
            headers: { 'content-type': 'text/event-stream' },
            status: 403,
          })
        await overlap?.()
        registered ||= payload.action === 'open'
        return new Response(null)
      }) as typeof globalThis.fetch
      // The calls of the node, and whether each fill carries a key authorization.
      const calls: string[] = []
      const store = Store.memory()
      const accounts = instance({
        ...(outcome !== 'own' && { fetch }),
        store,
        transport: custom(
          {
            // oxlint-disable-next-line typescript/require-await
            async request(request: { method: string; params?: unknown }) {
              if (request.method === 'eth_chainId') return '0xa5bf'
              if (request.method === 'eth_fillTransaction') {
                const [tx] = request.params as [Record<string, unknown>]
                calls.push(
                  tx.keyAuthorization ? 'fill with authorization' : 'fill',
                )
                return {
                  tx: {
                    ...tx,
                    chainId: '0xa5bf',
                    gas: '0x30d40',
                    maxFeePerGas: '0x4a817c800',
                    maxPriorityFeePerGas: '0x1',
                    type: '0x76',
                  },
                }
              }
              if (request.method !== 'eth_call')
                throw new Error(`The node does not answer ${request.method}.`)
              const [{ data }] = request.params as [{ data: Hex.Hex }]
              const { functionName } = decodeFunctionData({
                abi: Abis.accountKeychain,
                data,
              })
              calls.push(functionName)
              return encodeFunctionResult({
                abi: Abis.accountKeychain,
                functionName: 'getKey',
                result: {
                  enforceLimits: false,
                  expiry: BigInt(Math.floor(Date.now() / 1000) + 3600),
                  isRevoked: false,
                  keyId: registered
                    ? (held.accessKey!.keyAuthorization
                        .keyId as Address.Address)
                    : zeroAddress,
                  signatureType: 0,
                },
              })
            },
          },
          { retryCount: 0 },
        ),
      })
      await store.setItem(name, { state: { session: held }, version: 0 })
      await accounts.session.get()
      const manager = accounts.mpp.session({
        ...(outcome === 'own' && { fetch }),
        maxDeposit: '10',
      })

      let refusal: unknown
      if (outcome === 'overlapped')
        overlap = () =>
          manager.fetch('https://mpp.test/content').catch((error: unknown) => {
            refusal = error
          })
      if (outcome === 'stream') {
        await manager.sse('https://mpp.test/content')
        expect(calls).toMatchInlineSnapshot(`
          [
            "fill with authorization",
          ]
        `)
        return
      }

      const { status } = await manager.fetch('https://mpp.test/content')
      expect(refusal instanceof Error).toBe(outcome === 'overlapped')
      if (outcome === 'refused') {
        unpaid = true
        await manager.fetch('https://mpp.test/content')
        expect({ calls, status }).toMatchInlineSnapshot(`
        {
          "calls": [
            "fill with authorization",
          ],
          "status": 403,
        }
      `)
        return
      }
      const opened = calls.splice(0, 1)
      const start = performance.now()
      // The node takes no transaction, so the payment rejects after its fill.
      await accounts
        .pay({
          amount: '1',
          to: '0x00000000000000000000000000000000000000aa',
          token: '0x20c0000000000000000000000000000000000000',
        })
        .catch(() => undefined)

      expect({
        next: calls,
        opened,
        status,
        withinSecond: performance.now() - start < 1_000,
      }).toMatchInlineSnapshot(`
      {
        "next": [
          "getKey",
          "fill",
        ],
        "opened": [
          "fill with authorization",
        ],
        "status": 200,
        "withinSecond": true,
      }
    `)
    },
    10_000,
  )

  test('signs the first proof with the replacement access key without another unpaid request', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const store = Store.file(Path.join(directory, 'session.json'))
    const owner = Secp256k1.randomPrivateKey()
    const first = session({ expiry: 3600, owner })
    const second = Session.from({
      ...session({ expiry: 3600, owner }),
      expiresAt: first.expiresAt! + 1_000,
    })
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch, store })
    await store.setItem(name, { state: { session: first }, version: 0 })
    await accounts.session.get()
    await store.setItem(name, { state: { session: second }, version: 0 })

    await accounts.fetch('http://mpp.test/proof')

    const { challenge, payload } = Credential.deserialize<{
      signature: Hex.Hex
    }>(endpoint.requests[1]!.headers.get('authorization')!)
    const account = AccessKey.toAccount(AccessKey.from(second.accessKey!))
    const signature = await account.signTypedData(
      Proof.typedData({
        account: account.address,
        chainId: 42431,
        challengeId: challenge.id,
        realm: challenge.realm,
      }),
    )
    expect(payload.signature === signature).toMatchInlineSnapshot(`true`)
    // The server cannot verify the proof without a node. Each retry of mppx carries a credential.
    expect(
      endpoint.credentials.filter((sent) => !sent).length,
    ).toMatchInlineSnapshot(`1`)
  })

  test.each([
    { client: 'fetch', refused: 'before' },
    { client: 'fetch', refused: 'never' },
    { client: 'mcp', refused: 'before' },
    { client: 'mcp', refused: 'never' },
  ] as const)(
    'pays a charge of $client with the access key that another instance on the store signs in for without replay (previous refusal: $refused)',
    async ({ client, refused }) => {
      // Processes share the store, as they share `Store.redis`, without messages between them.
      const store = Store.memory()
      const owner = Secp256k1.randomPrivateKey()
      const first = session({ expiry: 3600, owner })
      // A later sign-in receives later tokens, which the read of the store adopts.
      const second = Session.from({
        ...session({ expiry: 3600, owner }),
        expiresAt: first.expiresAt! + 1_000,
      })
      const keyId = first.accessKey!.keyAuthorization.keyId.toLowerCase()
      // The access key of each fill. The node refuses the first one as revoked, and answers no other
      // call, so the charge fails after the fill that shows which access key pays.
      const fills: ('first' | 'second')[] = []
      const node = Http.createServer((request, response) => {
        let body = ''
        request.on('data', (chunk: Buffer) => (body += chunk))
        request.on('end', () => {
          const { id, method } = JSON.parse(body) as {
            id: number
            method: string
          }
          const revoked = body.toLowerCase().includes(keyId)
          if (method === 'eth_fillTransaction')
            fills.push(revoked ? 'first' : 'second')
          response.setHeader('content-type', 'application/json')
          response.end(
            JSON.stringify({
              error: {
                code: -32003,
                message: revoked
                  ? 'keychain validation failed: AccountKeychainError(KeyAlreadyRevoked(KeyAlreadyRevoked))'
                  : 'the node answers no call',
              },
              id,
              jsonrpc: '2.0',
            }),
          )
        })
      })
      await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve))
      onTestFinished(
        () => new Promise<void>((resolve) => node.close(() => resolve())),
      )
      const address = node.address()
      if (!address || typeof address === 'string') throw new Error('No port.')
      const endpoint = server({ amount: '0.01' })
      const accounts = instance({
        fetch: endpoint.fetch,
        store: Store.from({
          getItem: (key) => store.getItem(key),
          removeItem: (key) => store.removeItem(key),
          setItem: (key, value, options) => store.setItem(key, value, options),
        }),
        transport: http(`http://127.0.0.1:${address.port}`, { retryCount: 0 }),
      })
      let calls = 0
      async function charge() {
        if (client === 'fetch') return accounts.fetch('http://mpp.test/paid')
        return accounts
          .mpp()
          .mcp({
            callTool: () => {
              calls++
              return Promise.reject(
                Object.assign(new Error('Payment Required'), {
                  code: -32042,
                  data: { challenges: [offer(42431)], httpStatus: 402 },
                }),
              )
            },
          })
          .callTool({ arguments: {}, name: 'fortune' })
      }
      await store.setItem(name, { state: { session: first }, version: 0 })
      await accounts.session.get()
      if (refused === 'before')
        expect(
          await charge().catch((error: unknown) => (error as Error).name),
        ).toMatchInlineSnapshot(`"Accounts.AccessKeyRequiredError"`)

      // Another process signs the user in again, which writes its session to the store.
      await store.setItem(name, { state: { session: second }, version: 0 })
      const previous = calls + endpoint.requests.length
      fills.length = 0
      const error = await charge().catch((error: unknown) => error)

      expect({
        calls: calls + endpoint.requests.length - previous,
        fills: [...new Set(fills)],
        refused: error instanceof Accounts.AccessKeyRequiredError,
      }).toMatchInlineSnapshot(`
        {
          "calls": 1,
          "fills": [
            "second",
          ],
          "refused": false,
        }
      `)
    },
  )

  test('pays a charge when a read of the store fails', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const store = Store.file(path)
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch, store })
    await accounts.session.get()

    // A damaged file fails each read of the store, as a hand edit does.
    await Fs.writeFile(path, 'not json')

    await accounts.fetch('http://mpp.test/proof').catch(() => undefined)

    expect(endpoint.credentials.slice(0, 2)).toMatchInlineSnapshot(`
      [
        false,
        true,
      ]
    `)
  })

  test(
    'aborts a session manager request while its Postgres read waits for a transaction',
    { timeout: 30_000 },
    async () => {
      const database = new PGlite()
      onTestFinished(() => database.close())
      const reads: string[] = []
      const store = Store.postgres({
        query: (text, values) => {
          reads.push(text)
          return database.query(text, [...values])
        },
      })
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const accounts = instance({ store })
      await accounts.session.get()
      const manager = accounts.mpp.session()
      const controller = new AbortController()
      const errors: unknown[] = []

      // The transaction holds the connection until the request rejects.
      await database.transaction(async () => {
        reads.length = 0
        const request = manager
          .fetch('http://127.0.0.1:9', {
            signal: controller.signal,
          })
          .catch((error: unknown) => errors.push(error))
        await expect.poll(() => reads.length).toBe(1)
        controller.abort(new Error('The request timed out.'))

        await expect.poll(() => errors.length).toBe(1)
        await request
        expect(errors).toMatchInlineSnapshot(`
        [
          [Error: The request timed out.],
        ]
      `)
      })
    },
  )

  test(
    'aborts the first request of a session manager while the Postgres read of its start waits for a transaction',
    { timeout: 30_000 },
    async () => {
      const database = new PGlite()
      onTestFinished(() => database.close())
      const reads: string[] = []
      const store = Store.postgres({
        query: (text, values) => {
          reads.push(text)
          return database.query(text, [...values])
        },
      })
      await store.setItem(name, {
        state: { session: session({ expiry: 3600 }) },
        version: 0,
      })
      const accounts = instance({ store })
      const manager = accounts.mpp.session()
      const controller = new AbortController()
      const errors: unknown[] = []

      // The transaction holds the connection until the request rejects.
      await database.transaction(async () => {
        reads.length = 0
        const request = manager
          .fetch('http://127.0.0.1:9', {
            signal: controller.signal,
          })
          .catch((error: unknown) => errors.push(error))
        await expect.poll(() => reads.length).toBeGreaterThan(0)
        controller.abort(new Error('The request timed out.'))

        await expect.poll(() => errors.length).toBe(1)
        await request
        expect(errors).toMatchInlineSnapshot(`
          [
            [Error: The request timed out.],
          ]
        `)
      })
    },
  )

  test('reads the store at the next request of a session manager after its first request aborts during the Postgres read of its start', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const reads: string[] = []
    const store = Store.postgres({
      query: (text, values) => {
        reads.push(text)
        return database.query(text, [...values])
      },
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const accounts = instance({ store })
    const manager = accounts.mpp.session()
    const controller = new AbortController()

    // The transaction holds the connection until the first request rejects.
    const first = await database.transaction(async () => {
      reads.length = 0
      const request = manager
        .fetch('http://127.0.0.1:9', { signal: controller.signal })
        .catch((error: unknown) => error)
      await expect.poll(() => reads.length).toBeGreaterThan(0)
      controller.abort(new Error('The request timed out.'))
      return request
    })
    // The start's load then reads the session.
    await expect.poll(() => accounts.session.get()).toBeDefined()
    // Another process signs out, with no message to this instance.
    await store.removeItem(name)
    const second = await manager
      .fetch('http://127.0.0.1:9')
      .catch((error: unknown) => error)

    expect({ first, second }).toMatchInlineSnapshot(`
      {
        "first": [Error: The request timed out.],
        "second": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('rejects with the abort reason during the first session read without cancelling a concurrent restore', async () => {
    const controller = new AbortController()
    const memory = Store.memory()
    const store = Store.from({
      ...memory,
      getItem(key) {
        if (key === name) controller.abort(new Error('The request timed out.'))
        return memory.getItem(key)
      },
    })
    const accounts = instance({ store })

    const [error, restored] = await Promise.all([
      accounts
        .fetch('http://mpp.test/proof', { signal: controller.signal })
        .catch((error: unknown) => error),
      accounts.session.get(),
    ])

    expect({ error, restored }).toMatchInlineSnapshot(`
      {
        "error": [Error: The request timed out.],
        "restored": undefined,
      }
    `)
  })

  test('rejects the aborted first request of a session manager with an AbortError for a signal without a reason', async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const accounts = instance({ store })
    const manager = accounts.mpp.session()
    // React Native installs this polyfill as its global `AbortController`.
    const controller =
      new NativeAbortController() as unknown as globalThis.AbortController
    controller.abort()

    const error = await manager
      .fetch('http://127.0.0.1:9', { signal: controller.signal })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[AbortError: The operation was aborted.]`,
    )
  })

  test('reads the store at the next request of a session manager after its first request aborts', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const accounts = instance({ store })
    const manager = accounts.mpp.session()

    const first = await manager
      .fetch('http://127.0.0.1:9', {
        signal: AbortSignal.abort(new Error('The request timed out.')),
      })
      .catch((error: unknown) => error)
    // Another process signs out, with no message to this instance.
    await store.removeItem(name)
    const second = await manager
      .fetch('http://127.0.0.1:9')
      .catch((error: unknown) => error)

    expect({ first, second }).toMatchInlineSnapshot(`
      {
        "first": [Error: The request timed out.],
        "second": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test("sends a session manager's request whose `init` clears the aborted signal of its `Request` with null", async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const accounts = instance({ store })
    await accounts.session.get()
    const manager = accounts.mpp.session()
    const request = new Request('http://127.0.0.1:9/content', {
      signal: AbortSignal.abort(new Error('The request timed out.')),
    })

    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await manager
      .fetch(request, { signal: null })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
  })

  test('ignores the aborted signal of a `Request` whose `init` passes `signal: null`', async () => {
    const accounts = instance({ store: Store.memory() })
    const request = new Request('http://mpp.test/proof', {
      signal: AbortSignal.abort(new Error('The request timed out.')),
    })

    const error = await accounts
      .fetch(request, { signal: null })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test("rejects a charge with the reason of the request's signal when it aborts during a store read that stalls", async () => {
    const memory = Store.memory()
    const controller = new AbortController()
    let stalled = false
    // A store that queues commands while it reconnects, such as a Redis client, answers no read.
    const store = Store.from({
      ...memory,
      getItem: (key) => {
        if (!stalled || key !== name) return memory.getItem(key)
        controller.abort(new Error('The request timed out.'))
        return new Promise(() => {})
      },
      local: false,
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch, store })
    await accounts.session.get()
    stalled = true

    const error = await accounts
      .fetch('http://mpp.test/proof', { signal: controller.signal })
      .catch((error: unknown) => error)

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Error: The request timed out.],
      }
    `)
  })

  test("signs and sends no charge of an MCP tool call in `push` mode once the call's signal aborts during the charge's preparation", async () => {
    const controller = new AbortController()
    const events: string[] = []
    // The node aborts the call at the first read of the charge's preparation, and answers it.
    const transport = custom({
      // oxlint-disable-next-line typescript/require-await
      async request(request: { method: string; params?: unknown }) {
        if (request.method === 'eth_sendRawTransactionSync') {
          events.push('broadcast')
          throw new Error('The node refused the transaction.')
        }
        if (!controller.signal.aborted) {
          events.push(`abort at ${request.method}`)
          controller.abort(new Error('The call was cancelled.'))
        }
        if (request.method === 'eth_chainId') return '0xa5bf'
        if (request.method !== 'eth_fillTransaction')
          throw new Error(`The node does not answer ${request.method}.`)
        const [tx] = request.params as [Record<string, unknown>]
        return {
          tx: {
            ...tx,
            gas: '0x30d40',
            maxFeePerGas: '0x3b9aca00',
            maxPriorityFeePerGas: '0x3b9aca00',
            nonce: '0x0',
          },
        }
      },
    })
    const store = Store.memory()
    const accounts = instance({ store, transport })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'charge',
      realm: 'mcp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    // The tool answers each call without a credential with a charge of 0.01.
    const client = {
      callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
        if (params._meta?.['org.paymentauth/credential'] !== undefined) {
          events.push('paid call')
          return Promise.resolve({ content: [] })
        }
        events.push('payment required')
        return Promise.reject(
          Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [challenge] },
          }),
        )
      },
    }

    const error = await accounts
      .mpp({ mode: 'push' })
      .mcp(client)
      .callTool({ arguments: {}, name: 'fortune' }, undefined, {
        signal: controller.signal,
      })
      .catch((error: unknown) => error)

    expect({ error, events }).toMatchInlineSnapshot(`
      {
        "error": [Error: The call was cancelled.],
        "events": [
          "payment required",
          "abort at eth_fillTransaction",
        ],
      }
    `)
  })

  test("sends no paid MCP tool call in `push` mode once the call's signal aborts during the broadcast, to a client that ignores the signal", async () => {
    const controller = new AbortController()
    const events: string[] = []
    const broadcast = Promise.withResolvers<void>()
    // The node answers the broadcast only after the abort.
    const transport = custom({
      async request(request: { method: string; params?: unknown }) {
        if (request.method === 'eth_chainId') return '0xa5bf'
        if (request.method === 'eth_sendRawTransactionSync') {
          events.push('broadcast')
          controller.abort(new Error('The call was cancelled.'))
          await broadcast.promise
          const [serialized] = request.params as [Hex.Hex]
          return {
            blockHash: `0x${'11'.repeat(32)}`,
            blockNumber: '0x1',
            contractAddress: null,
            cumulativeGasUsed: '0x5208',
            effectiveGasPrice: '0x3b9aca00',
            from: '0x00000000000000000000000000000000000000bb',
            gasUsed: '0x5208',
            logs: [],
            logsBloom: `0x${'00'.repeat(256)}`,
            status: '0x1',
            to: '0x20c0000000000000000000000000000000000000',
            transactionHash: Hash.keccak256(serialized),
            transactionIndex: '0x0',
            type: '0x76',
          }
        }
        if (request.method !== 'eth_fillTransaction')
          throw new Error(`The node does not answer ${request.method}.`)
        const [tx] = request.params as [Record<string, unknown>]
        return {
          tx: {
            ...tx,
            gas: '0x30d40',
            maxFeePerGas: '0x3b9aca00',
            maxPriorityFeePerGas: '0x3b9aca00',
            nonce: '0x0',
          },
        }
      },
    })
    const store = Store.memory()
    const accounts = instance({ store, transport })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'charge',
      realm: 'mcp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    // The tool answers each call without a credential with a charge of 0.01.
    const paid = Promise.withResolvers<void>()
    const client = {
      callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
        if (params._meta?.['org.paymentauth/credential'] !== undefined) {
          events.push('paid call')
          paid.resolve()
          return Promise.resolve({ content: [] })
        }
        events.push('payment required')
        return Promise.reject(
          Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [challenge] },
          }),
        )
      },
    }

    const error = await accounts
      .mpp({ mode: 'push' })
      .mcp(client)
      .callTool({ arguments: {}, name: 'fortune' }, undefined, {
        signal: controller.signal,
      })
      .catch((error: unknown) => error)
    broadcast.resolve()
    // mppx sends the paid call once the broadcast settles, if at all.
    await Promise.race([
      paid.promise,
      new Promise((resolve) => setTimeout(resolve, 200)),
    ])

    expect({ error, events }).toMatchInlineSnapshot(`
      {
        "error": [Error: The call was cancelled.],
        "events": [
          "payment required",
          "broadcast",
        ],
      }
    `)
  })

  test("rejects an MCP tool call with an AbortError once its signal without `throwIfAborted` or `reason` aborts during the charge's preparation", async () => {
    // React Native installs this polyfill as its global `AbortController`.
    const controller =
      new NativeAbortController() as unknown as globalThis.AbortController
    const events: string[] = []
    // The node aborts the call at the first read of the charge's preparation.
    const transport = custom({
      // oxlint-disable-next-line typescript/require-await
      async request(request: { method: string }) {
        if (!controller.signal.aborted) {
          events.push(`abort at ${request.method}`)
          controller.abort()
        }
        throw new Error(`The node does not answer ${request.method}.`)
      },
    })
    const store = Store.memory()
    const accounts = instance({ store, transport })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'charge',
      realm: 'mcp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    // The tool answers each call without a credential with a charge of 0.01.
    const client = {
      callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
        if (params._meta?.['org.paymentauth/credential'] !== undefined) {
          events.push('paid call')
          return Promise.resolve({ content: [] })
        }
        events.push('payment required')
        return Promise.reject(
          Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [challenge] },
          }),
        )
      },
    }

    const error = await accounts
      .mpp()
      .mcp(client)
      .callTool({ arguments: {}, name: 'fortune' }, undefined, {
        signal: controller.signal,
      })
      .catch((error: unknown) => error)

    expect({ error, events }).toMatchInlineSnapshot(`
      {
        "error": [AbortError: The operation was aborted.],
        "events": [
          "payment required",
          "abort at eth_fillTransaction",
        ],
      }
    `)
  })

  test.each(['error', 'result'] as const)(
    "rejects an MCP tool call whose charge reverts once a concurrent charge spent the access key's limit with mpp.LimitError, after a failure as its %s",
    async (failure) => {
      const { error, requests } = await collision({ failure })

      expect(error).toBeInstanceOf(LimitError)
      expect({
        amount: (error as LimitError).amount,
        limit: (error as LimitError).limit,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "amount": "3",
          "limit": "2",
          "requests": [
            "fill",
            "paid call",
            "getKey",
            "receipt",
            "getRemainingLimitWithPeriod",
          ],
        }
      `)
    },
  )

  test.each(['error', 'result'] as const)(
    "rejects an MCP tool call whose charge in `push` mode reverts once a concurrent charge spent the access key's limit with mpp.LimitError, after a failure as its %s",
    async (failure) => {
      const { error, requests } = await collision({ failure, mode: 'push' })

      expect(error).toBeInstanceOf(LimitError)
      expect({
        amount: (error as LimitError).amount,
        limit: (error as LimitError).limit,
        requests,
      }).toMatchInlineSnapshot(`
        {
          "amount": "3",
          "limit": "2",
          "requests": [
            "fill",
            "send",
            "paid call",
            "getRemainingLimitWithPeriod",
          ],
        }
      `)
    },
  )

  test.each([undefined, 'x'.repeat(50_000)])(
    "rejects a charge of `fetch` in `push` mode that reverts once a concurrent charge spent the access key's limit with mpp.LimitError, also for a credential that exceeds the decoder limit",
    async (description) => {
      const { error, requests } = await collision({
        description,
        failure: 'response',
        mode: 'push',
      })

      expect({
        amount: (error as LimitError).amount,
        limit: (error as LimitError).limit,
        name: (error as Error).name,
        requests,
      }).toMatchInlineSnapshot(`
      {
        "amount": "3",
        "limit": "2",
        "name": "mpp.LimitError",
        "requests": [
          "fill",
          "send",
          "paid call",
          "getRemainingLimitWithPeriod",
        ],
      }
    `)
    },
  )

  test("returns the endpoint's failure of a charge of `fetch` in `push` mode that reverts within the limit, once a later charge spent the limit", async () => {
    const { error } = await collision({
      failure: 'response',
      later: true,
      mode: 'push',
    })

    expect((error as Response).status).toMatchInlineSnapshot(`500`)
  })

  test("rejects a charge of `fetch` with the reason of the request's signal once it aborts during the receipt read of a failed charge", async () => {
    const { error } = await collision({
      controller: new AbortController(),
      failure: 'response',
    })

    expect(error).toMatchInlineSnapshot(`[Error: The user left the page.]`)
  })

  test('keeps the failure of an MCP tool call whose charge reverts within the limit, once a later charge spent the limit', async () => {
    const { error } = await collision({ failure: 'error', later: true })

    expect(error).toMatchInlineSnapshot(
      `[Error: An internal payment error occurred.]`,
    )
  })

  test("keeps the refusal of an MCP tool's second charge, once a concurrent charge spent the limit of the first one", async () => {
    const { error, requests } = await collision({ failure: 'charge' })

    expect({
      name: (error as Error).name,
      requests,
    }).toMatchInlineSnapshot(`
      {
        "name": "PaymentExpiredError",
        "requests": [
          "fill",
          "paid call",
          "getKey",
        ],
      }
    `)
  })

  test("rejects an MCP tool call with the abort's reason once its signal aborts during the receipt read of a failed charge", async () => {
    const controller = new AbortController()
    const { error } = await collision({
      controller,
      failure: 'result',
    })

    expect(error).toMatchInlineSnapshot(`[Error: The user left the page.]`)
  })

  test("signs and sends no charge of a request in `push` mode once the request's signal aborts during the charge's preparation", async () => {
    const controller = new AbortController()
    const events: string[] = []
    // The node aborts the request at the first read of the charge's preparation, and answers it.
    const transport = custom({
      // oxlint-disable-next-line typescript/require-await
      async request(request: { method: string; params?: unknown }) {
        if (request.method === 'eth_sendRawTransactionSync') {
          events.push('broadcast')
          throw new Error('The node refused the transaction.')
        }
        if (!controller.signal.aborted) {
          events.push(`abort at ${request.method}`)
          controller.abort(new Error('The request was cancelled.'))
        }
        if (request.method === 'eth_chainId') return '0xa5bf'
        if (request.method !== 'eth_fillTransaction')
          throw new Error(`The node does not answer ${request.method}.`)
        const [tx] = request.params as [Record<string, unknown>]
        return {
          tx: {
            ...tx,
            gas: '0x30d40',
            maxFeePerGas: '0x3b9aca00',
            maxPriorityFeePerGas: '0x3b9aca00',
            nonce: '0x0',
          },
        }
      },
    })
    const endpoint = server({ amount: '0.01' })
    const store = Store.memory()
    const accounts = instance({ fetch: endpoint.fetch, store, transport })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()

    const error = await accounts
      .mpp({ mode: 'push' })
      .fetch('http://mpp.test/fortune', { signal: controller.signal })
      .catch((error: unknown) => error)

    expect({
      credentials: endpoint.credentials,
      error,
      events,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Error: The request was cancelled.],
        "events": [
          "abort at eth_fillTransaction",
        ],
      }
    `)
  })

  test('rejects a charge with an AbortError, and sends no credential, once its signal without `throwIfAborted` or `reason` aborts at the challenge', async () => {
    // React Native installs this polyfill as its global `AbortController`.
    const controller =
      new NativeAbortController() as unknown as globalThis.AbortController
    const endpoint = server({ amount: '0.01' })
    const store = Store.memory()
    // Node's `Request` takes only its own `AbortSignal`, so the endpoint drops the polyfill's. The
    // request aborts once the endpoint answers it with the challenge.
    const accounts = instance({
      fetch: (async (input, init) => {
        const response = await endpoint.fetch(input, { ...init, signal: null })
        if (response.status === 402) controller.abort()
        return response
      }) as typeof globalThis.fetch,
      store,
      transport: fill(),
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()

    const error = await accounts
      .mpp()
      .fetch('http://mpp.test/fortune', { signal: controller.signal })
      .catch((error: unknown) => error)

    expect({
      credentials: endpoint.credentials,
      error,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [AbortError: The operation was aborted.],
      }
    `)
  })

  test('signs and sends no charge of a request in `push` mode once its signal aborts, when another request of the payer receives a challenge of the same ID', async () => {
    const first = new AbortController()
    const events: string[] = []
    // The node aborts the first request at the first read of a charge's preparation.
    const transport = custom({
      // oxlint-disable-next-line typescript/require-await
      async request(request: { method: string; params?: unknown }) {
        if (request.method === 'eth_sendRawTransactionSync') {
          events.push('broadcast')
          throw new Error('The node refused the transaction.')
        }
        if (!first.signal.aborted) {
          events.push(`abort first at ${request.method}`)
          first.abort(new Error('The first request was cancelled.'))
        }
        if (request.method === 'eth_chainId') return '0xa5bf'
        if (request.method !== 'eth_fillTransaction')
          throw new Error(`The node does not answer ${request.method}.`)
        const [tx] = request.params as [Record<string, unknown>]
        return {
          tx: {
            ...tx,
            gas: '0x30d40',
            maxFeePerGas: '0x3b9aca00',
            maxPriorityFeePerGas: '0x3b9aca00',
            nonce: '0x0',
          },
        }
      },
    })
    // The endpoint answers both requests, once both arrived, with the same challenge.
    const endpoint = server({ amount: '0.01' })
    let arrive: () => void = () => {}
    const arrived = new Promise<void>((resolve) => {
      let count = 0
      arrive = () => {
        if (++count === 2) resolve()
      }
    })
    let challenge: Promise<Response> | undefined
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      arrive()
      await arrived
      challenge ??= endpoint.fetch(input, init)
      return (await challenge).clone()
    }) as typeof globalThis.fetch
    const store = Store.memory()
    const accounts = instance({ fetch, store, transport })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()
    const payer = accounts.mpp({ mode: 'push' })

    const second = new AbortController()
    const results = await Promise.all([
      payer
        .fetch('http://mpp.test/fortune', { signal: first.signal })
        .catch((error: unknown) => {
          events.push('first settled')
          second.abort(new Error('The second request was cancelled.'))
          return error
        }),
      payer
        .fetch('http://mpp.test/fortune', { signal: second.signal })
        .catch((error: unknown) => {
          events.push('second settled')
          return error
        }),
    ])

    expect({ errors: results, events }).toMatchInlineSnapshot(`
      {
        "errors": [
          [Error: The first request was cancelled.],
          [Error: The second request was cancelled.],
        ],
        "events": [
          "abort first at eth_fillTransaction",
          "first settled",
          "second settled",
        ],
      }
    `)
  })

  test('signs a new charge for a challenge of the same ID with another amount, which the endpoint answers to the paid request', async () => {
    const transport = fill()
    const endpoint = repriced({ amounts: ['10000', '20000'] })
    const store = Store.memory()
    const accounts = instance({ fetch: endpoint.fetch, store, transport })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()

    // The payer reuses the credential of a challenge only for a request with a signal.
    const response = await accounts.mpp().fetch('http://mpp.test/fortune', {
      signal: new AbortController().signal,
    })

    expect({
      amounts: endpoint.amounts,
      distinctNonces: endpoint.nonces.size,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "amounts": [
          "10000000000",
          "20000000000",
        ],
        "distinctNonces": 2,
        "status": 200,
      }
    `)
  })

  test("sends no credential again for the same challenge once the request's signal aborts", async () => {
    const controller = new AbortController()
    const transport = fill()
    // The endpoint answers the paid request with the same challenge, and the request aborts then.
    const endpoint = repriced({
      amounts: ['10000', '10000'],
      paid: () => controller.abort(new Error('The request was cancelled.')),
    })
    const store = Store.memory()
    const accounts = instance({ fetch: endpoint.fetch, store, transport })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await accounts.session.get()

    const error = await accounts
      .mpp()
      .fetch('http://mpp.test/fortune', { signal: controller.signal })
      .catch((error: unknown) => error)

    expect({ amounts: endpoint.amounts, error }).toMatchInlineSnapshot(`
      {
        "amounts": [
          "10000000000",
        ],
        "error": [Error: The request was cancelled.],
      }
    `)
  })

  test('refuses each request of a session manager with Accounts.SignedOutError, before any request, once another instance on the store signs out', async () => {
    const store = Store.memory()
    const first = instance({ store })
    const second = instance({ store })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await Promise.all([first.session.get(), second.session.get()])
    const manager = first.mpp.session()

    // Nothing listens at Tempo ID's URL, so the revocation fails, but the sign-out empties the store.
    await second.signOut().catch(() => undefined)
    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test("signs no charge when another charge's read of the store adopts later tokens before another instance on the store signs out", async () => {
    const memory = Store.memory()
    const held = session({ expiry: 3600 })
    // While `gated` holds, each read of the stored session waits for its release.
    const reads: (() => void)[] = []
    let gated = false
    const store = Store.from({
      ...memory,
      async getItem(key) {
        if (gated && key === name)
          await new Promise<void>((resolve) => reads.push(resolve))
        return memory.getItem(key)
      },
      local: false,
    })
    const save = (value: Session.Any) =>
      memory.setItem(name, { state: { session: value }, version: 0 })
    await save(held)
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch, store })
    await accounts.session.get()
    const charge = () =>
      accounts.fetch('http://mpp.test/proof').catch((error: unknown) => error)

    // The reads of both charges start before either one completes.
    gated = true
    const first = charge()
    await expect.poll(() => reads.length).toBe(1)
    const second = charge()
    await expect.poll(() => reads.length).toBe(2)
    gated = false
    await save({
      ...held,
      accessToken: 'later',
      expiresAt: held.expiresAt + 1,
    })
    reads[0]!()
    await first
    const credentials = endpoint.credentials.length
    await memory.removeItem(name)
    reads[1]!()
    const error = await second

    expect({
      credentials: endpoint.credentials.slice(credentials),
      error,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('refuses a charge of a fixed session with Accounts.SignedOutError, before the access key signs, once its access key expires during the request', async () => {
    const gate = Promise.withResolvers<void>()
    const endpoint = server({ hold: gate.promise })
    const accounts = instance({ fetch: endpoint.fetch })
    const fixed = session({ expiry: 2 })

    // The endpoint answers the first request only once the access key expired.
    const pending = accounts
      .mpp({ session: fixed })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    await expect
      .poll(() => AccessKey.expired(fixed.accessKey!), { timeout: 4_000 })
      .toBe(true)
    gate.resolve()
    const error = await pending

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test("refuses a charge with Accounts.SignedOutError, before the access key signs, once the access key of the instance's session expires during the request", async () => {
    const store = Store.memory()
    const gate = Promise.withResolvers<void>()
    const endpoint = server({ hold: gate.promise })
    const accounts = instance({ fetch: endpoint.fetch, store })
    const stored = session({ expiry: 2 })
    await store.setItem(name, { state: { session: stored }, version: 0 })
    await accounts.session.get()

    // The endpoint answers the first request only once the access key expired.
    const pending = accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    await expect
      .poll(() => AccessKey.expired(stored.accessKey!), { timeout: 4_000 })
      .toBe(true)
    gate.resolve()
    const error = await pending

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test("refuses a charge with Accounts.AccessKeyRequiredError, before the access key signs, once the access key of the instance's session on the chain expires during the request, while an access key on another chain holds", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    const gate = Promise.withResolvers<void>()
    const endpoint = server({ hold: gate.promise })
    const accounts = instance({ fetch: endpoint.fetch, store })
    const stored = Session.from({
      ...session({ expiry: 2, owner }),
      accessKeys: [session({ chainId: 4217, expiry: 3600, owner }).accessKey!],
    })
    await store.setItem(name, { state: { session: stored }, version: 0 })
    await accounts.session.get()

    // The endpoint answers the first request only once the access key on the chain expired.
    const pending = accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    await expect
      .poll(() => AccessKey.expired(stored.accessKey!), { timeout: 4_000 })
      .toBe(true)
    gate.resolve()
    const error = await pending
    const held = await accounts.session.get()

    expect({
      credentials: endpoint.credentials,
      error: (error as Error).name,
      signedIn: held !== undefined,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": "Accounts.AccessKeyRequiredError",
        "signedIn": true,
      }
    `)
  })

  test('refuses a charge with Accounts.SignedOutError, before the access key signs, once its access key on the chain expires and the same user signs in again during the request', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    const gate = Promise.withResolvers<void>()
    const endpoint = server({ hold: gate.promise })
    const accounts = instance({ fetch: endpoint.fetch, store })
    const stored = session({ expiry: 2, owner })
    await store.setItem(name, { state: { session: stored }, version: 0 })
    await accounts.session.get()

    // The endpoint answers the first request only once the access key expired, and the same user
    // signed in again with an access key on another chain.
    const pending = accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    await expect
      .poll(() => AccessKey.expired(stored.accessKey!), { timeout: 4_000 })
      .toBe(true)
    await accounts.signOut()
    await accounts.renew.commit(
      Session.from({
        ...session({ expiry: -60, owner }),
        accessKeys: [
          session({ chainId: 4217, expiry: 3600, owner }).accessKey!,
        ],
      }),
    )
    gate.resolve()
    const error = await pending

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test("rejects a charge in `push` mode with Accounts.AccessKeyRequiredError, before the access key signs, once its access key on the chain expires during the charge's preparation, while an access key on another chain holds", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const stored = Session.from({
      ...session({ expiry: 2, owner }),
      accessKeys: [session({ chainId: 4217, expiry: 3600, owner }).accessKey!],
    })
    const events: string[] = []
    // The node answers the fill of the charge only once the access key expired.
    const transport = custom({
      async request(request: { method: string; params?: unknown }) {
        if (request.method === 'eth_sendRawTransactionSync') {
          events.push('broadcast')
          throw new Error('The node refused the transaction.')
        }
        if (request.method === 'eth_chainId') return '0xa5bf'
        if (request.method !== 'eth_fillTransaction')
          throw new Error(`The node does not answer ${request.method}.`)
        await expect
          .poll(() => AccessKey.expired(stored.accessKey!), { timeout: 4_000 })
          .toBe(true)
        events.push('fill')
        const [tx] = request.params as [Record<string, unknown>]
        return {
          tx: {
            ...tx,
            gas: '0x30d40',
            maxFeePerGas: '0x3b9aca00',
            maxPriorityFeePerGas: '0x3b9aca00',
            nonce: '0x0',
          },
        }
      },
    })
    const store = Store.memory()
    const accounts = instance({ store, transport })
    await store.setItem(name, { state: { session: stored }, version: 0 })
    await accounts.session.get()
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'charge',
      realm: 'mcp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    // The tool answers each call without a credential with a charge of 0.01.
    const client = {
      callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
        if (params._meta?.['org.paymentauth/credential'] !== undefined) {
          events.push('paid call')
          return Promise.resolve({ content: [] })
        }
        events.push('payment required')
        return Promise.reject(
          Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [challenge] },
          }),
        )
      },
    }

    const error = await accounts
      .mpp({ mode: 'push' })
      .mcp(client)
      .callTool({ arguments: {}, name: 'fortune' })
      .catch((error: unknown) => error)

    expect({ error: (error as Error).name, events }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.AccessKeyRequiredError",
        "events": [
          "payment required",
          "fill",
        ],
      }
    `)
  })

  test("signs a charge with a guest session's key pair, and refuses it with Accounts.SignedOutError once a sign-out during the request ends the session", async () => {
    const store = Store.memory()
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch, store })
    await accounts.renew.commit(await Guest.session(accounts.config))
    const gate = Promise.withResolvers<void>()
    const held = server({ hold: gate.promise })
    const later = instance({ fetch: held.fetch, store })
    await later.session.get()

    // The endpoint's chain never answers, so it refuses the signed credential.
    await accounts.fetch('http://mpp.test/proof').catch(() => undefined)
    const pending = later
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    await expect.poll(() => held.credentials).toEqual([false])
    await later.signOut()
    gate.resolve()
    const error = await pending

    expect({
      error,
      held: held.credentials,
      signed: endpoint.credentials,
    }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "held": [
          false,
        ],
        "signed": [
          false,
          true,
        ],
      }
    `)
  })

  test('refuses a charge of a guest session with Accounts.SignedOutError, and sends no credential, once a sign-out during the read of its key pair ends the session', async () => {
    const memory = Store.memory()
    let armed = false
    const endpoint = server()
    const accounts = instance({
      fetch: endpoint.fetch,
      // The signature's read of the key pair signs the instance out first, once armed.
      store: Store.from({
        ...memory,
        getItem: async (key) => {
          if (armed && key.startsWith('tempo-id:guest:')) {
            armed = false
            await accounts.signOut()
          }
          return await memory.getItem(key)
        },
      }),
    })
    await accounts.renew.commit(await Guest.session(accounts.config))
    await accounts.session.get()
    armed = true

    const error = await accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      armed,
      credentials: endpoint.credentials,
      error,
      session: await accounts.session.get(),
    }).toMatchInlineSnapshot(`
      {
        "armed": false,
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "session": undefined,
      }
    `)
  })

  test('refuses a charge of a guest session without `maxAmount` with mpp.MaxAmountRequiredError, before its key pair signs', async () => {
    const endpoint = server({ amount: '1' })
    const accounts = instance({ fetch: endpoint.fetch, store: Store.memory() })
    await accounts.renew.commit(await Guest.session(accounts.config))

    const error = await accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    // With `maxAmount`, the charge passes the check, and fails at the chain, where nothing listens.
    const capped = await accounts
      .mpp({ maxAmount: '1' })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      capped: capped instanceof MaxAmountRequiredError,
      credentials: endpoint.credentials,
      error,
    }).toMatchInlineSnapshot(`
      {
        "capped": false,
        "credentials": [
          false,
          false,
        ],
        "error": [mpp.MaxAmountRequiredError: Missing \`maxAmount\`: a guest account has no access key limits, so a charge needs a bound. Pass \`maxAmount\` to the payer, such as \`accounts.mpp({ maxAmount: '1' })\`.],
      }
    `)
  })

  test('sends the requests of a session manager of a guest session with `maxDeposit`, refuses them with Accounts.SignedOutError after a sign-out, and refuses a manager without `maxDeposit` with mpp.MaxDepositRequiredError', async () => {
    const accounts = instance({ store: Store.memory() })
    await accounts.renew.commit(await Guest.session(accounts.config))
    const unbounded = (() => {
      try {
        return accounts.mpp.session()
      } catch (error) {
        return error
      }
    })()
    const manager = accounts.mpp({ maxDeposit: '1' }).session()

    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const sent = await (async () =>
      manager.fetch('http://127.0.0.1:9/content'))().catch(
      (error: unknown) => error,
    )
    await accounts.signOut()
    const ended = await (async () =>
      manager.fetch('http://127.0.0.1:9/content'))().catch(
      (error: unknown) => error,
    )
    // No channel is open, so the close signs nothing, and a sign-out never refuses it.
    const closed = await manager.close().catch((error: unknown) => error)

    expect([unbounded, sent, ended, closed]).toMatchInlineSnapshot(`
      [
        [mpp.MaxDepositRequiredError: Missing \`maxDeposit\`: a guest account has no access key limits, so a channel needs a bound. Pass \`maxDeposit\` to the payer, such as \`accounts.mpp({ maxDeposit: '1' })\`.],
        [TypeError: fetch failed],
        [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        undefined,
      ]
    `)
  })

  test("refuses the requests of the default plugin's session manager of a guest session with Accounts.SignedOutError after a sign-out and another guest session", async () => {
    const store = Store.memory()
    // Without an `mpp` plugin, the instance's default plugin loads `accounts/mpp` at the first request.
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      guest: true,
      plugins: [viem({ transport: http('http://127.0.0.1:9') }), renew()],
      store,
      url: 'http://127.0.0.1:9',
    })
    const first = await Guest.session(accounts.config)
    await accounts.renew.commit(first)
    const manager = accounts.mpp({ maxDeposit: '1' }).session()

    await accounts.signOut()
    await Guest.disconnect(accounts.config)
    const second = await Guest.session(accounts.config)
    await accounts.renew.commit(second)
    const error = await (async () =>
      manager.fetch('http://127.0.0.1:9/content'))().catch(
      (error: unknown) => error,
    )
    // A manager created under the second guest session sends its request, which rejects with a
    // network error, since nothing listens at the URL.
    const current = await (async () =>
      accounts
        .mpp({ maxDeposit: '1' })
        .session()
        .fetch('http://127.0.0.1:9/content'))().catch((error: unknown) => error)

    expect([first.address === second.address, error, current])
      .toMatchInlineSnapshot(`
        [
          false,
          [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
          [TypeError: fetch failed],
        ]
      `)
  })

  test("refuses a payer's charge and a session manager's request of a guest session with Accounts.SignedOutError, before its key pair signs, once another process on `Store.file` signs out and starts the guest session again", async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const endpoint = server()
    const accounts = instance({
      fetch: endpoint.fetch,
      store: Store.file(path),
    })
    const started = await Guest.session(accounts.config)
    await accounts.renew.commit(started)
    const payer = accounts.mpp({ maxAmount: '1' })
    const manager = accounts.mpp({ maxDeposit: '1' }).session()
    // The endpoint's chain never answers, so it refuses the signed credential.
    await payer.fetch('http://mpp.test/proof').catch(() => undefined)
    // Another process sends this one no message, so this instance never holds the signed-out state.
    // A sign-out keeps the key pair, so the next start holds the same guest account. Its revision is
    // set explicitly, since two starts in one millisecond share `Date.now()`.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Guest from '../actions/guest.ts'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Plugin from '../Plugin.ts'",
          "import * as Store from '../Store.ts'",
          'const accounts = Accounts.create({',
          '  chain: 42431,',
          "  clientId: 'https://app.example.com',",
          '  guest: true,',
          '  plugins: [',
          '    Plugin.from({',
          '      actions: (context) => ({ commit: (value) => context.session.change().commit(value) }),',
          "      id: 'renew',",
          '    }),',
          '  ],',
          '  store: Store.file(process.env.STORE),',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await accounts.session.get()',
          'await accounts.signOut()',
          'const session = await Guest.session(accounts.config)',
          'await accounts.renew.commit({ ...session, revision: Number(process.env.REVISION) })',
          'process.stdout.write(session.address)',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const address = await new Promise<string>((resolve, reject) => {
      const child = ChildProcess.spawn(
        process.execPath,
        ['--input-type=module'],
        {
          env: {
            ...process.env,
            REVISION: String(started.revision + 1),
            STORE: path,
          },
        },
      )
      let stderr = ''
      let stdout = ''
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
      })
      child.on('close', (code) => {
        if (code === 0) resolve(stdout)
        else reject(new Error(stderr))
      })
      child.stdin.end(output.outputFiles[0]!.text)
    })

    const error = await payer
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    const ended = await (async () =>
      manager.fetch('http://127.0.0.1:9/content'))().catch(
      (error: unknown) => error,
    )

    expect({
      credentials: endpoint.credentials,
      ended,
      error,
      revision: await (async () => {
        const current = await accounts.session.get()
        return (
          !!current &&
          Session.guest(current) &&
          current.revision === started.revision + 1
        )
      })(),
      same: address === started.address,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
          true,
          false,
        ],
        "ended": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "revision": true,
        "same": true,
      }
    `)
  })

  test.for([
    [
      "`maxDeposit: ''`",
      { maxDeposit: '' },
      undefined,
      'mpp.MaxDepositInvalidError',
    ],
    [
      "`maxDeposit: '0'`",
      { maxDeposit: '0' },
      undefined,
      'mpp.MaxDepositInvalidError',
    ],
    [
      '`maxDeposit` of 7 decimals',
      { maxDeposit: '0.0000001' },
      undefined,
      'mpp.MaxDepositInvalidError',
    ],
    [
      "a call's `maxDeposit: ''`",
      { maxDeposit: '1' },
      { maxDeposit: '' },
      'mpp.MaxDepositInvalidError',
    ],
    [
      "a call's absent `maxDeposit`, which keeps the payer's",
      { maxDeposit: '1' },
      { maxDeposit: undefined },
      'TypeError',
    ],
  ] as const)(
    'resolves the `maxDeposit` of a guest session manager with %s',
    async ([, overrides, parameters, expected]) => {
      const accounts = instance({ store: Store.memory() })
      await accounts.renew.commit(await Guest.session(accounts.config))

      // Nothing listens at the URL, so a request of a manager that its check accepts rejects with
      // a network error, a `TypeError`.
      const error = await (async () =>
        accounts
          .mpp(overrides)
          .session(parameters)
          .fetch('http://127.0.0.1:9/content'))().catch(
        (error: unknown) => error,
      )

      expect(error instanceof Error && error.name).toBe(expected)
    },
  )

  test("refuses a charge of a guest session with `maxAmount: ''` with mpp.MaxAmountInvalidError, before any request", async () => {
    const endpoint = server({ amount: '1' })
    const accounts = instance({ fetch: endpoint.fetch, store: Store.memory() })
    await accounts.renew.commit(await Guest.session(accounts.config))

    const error = await accounts
      .mpp({ maxAmount: '' })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [],
        "error": [mpp.MaxAmountInvalidError: Invalid \`maxAmount\`: "" is not a decimal amount of 0 or more. Pass a decimal string, such as \`'0.1'\`.],
      }
    `)
  })

  test('refuses a charge with Accounts.SignedOutError, before the access key signs, once the same user signs in again after a sign-out during the request', async () => {
    const store = Store.memory()
    const gate = Promise.withResolvers<void>()
    const endpoint = server({ hold: gate.promise })
    const accounts = instance({ fetch: endpoint.fetch, store })
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(name, {
      state: { session: session({ expiry: 3600, owner }) },
      version: 0,
    })
    await accounts.session.get()

    // The endpoint answers the first request only once the same user signed in again. Nothing
    // listens at Tempo ID's URL, so the revocation fails, but the sign-out ends the session.
    const pending = accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)
    await expect.poll(() => endpoint.credentials).toEqual([false])
    await accounts.signOut().catch(() => undefined)
    await accounts.renew.commit(session({ expiry: 3600, owner }))
    gate.resolve()
    const error = await pending

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('pays a charge of a session that holds the same access key again after a sign-out', async () => {
    const store = Store.memory()
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch, store })
    const stored = session({ expiry: 3600 })
    await store.setItem(name, { state: { session: stored }, version: 0 })
    await accounts.session.get()
    await accounts.fetch('http://mpp.test/proof').catch(() => undefined)
    // Nothing listens at Tempo ID's URL, so the revocation fails, but the sign-out ends the session.
    await accounts.signOut().catch(() => undefined)
    await accounts.renew.commit(stored)
    endpoint.credentials.length = 0

    await accounts.fetch('http://mpp.test/proof').catch(() => undefined)

    expect(endpoint.credentials.slice(0, 2)).toMatchInlineSnapshot(`
      [
        false,
        true,
      ]
    `)
  })

  test('rejects a charge whose only offer names another chain with mpp.ChainError, before the access key signs', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const endpoint = server({ amount: '0.5' })
    // The endpoint offers its charge on Tempo mainnet only, and the access key acts on Tempo testnet.
    const mainnet = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await endpoint.fetch(input, init)
      if (response.status !== 402) return response
      const challenge = Challenge.fromResponse(response)
      const rewritten = Challenge.from({
        ...challenge,
        request: {
          ...challenge.request,
          methodDetails: {
            ...(challenge.request.methodDetails as object),
            chainId: 4217,
          },
        },
      })
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(rewritten) },
        status: 402,
      })
    }
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]) as never,
    })
    const error = await instance({ fetch: mainnet, store })
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('http://mpp.test/proof')
      .catch((error: Error) => error)

    expect({
      credentials: endpoint.credentials,
      error: error instanceof ChainError,
      message: (error as Error).message,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": true,
        "message": "The charge is on chain 4217, but the payer acts on chain 42431. Pay on chain 42431.",
      }
    `)
  })

  test.each(['error', 'result'] as const)(
    'rejects an MCP tool call whose only charge names another chain with mpp.ChainError, before the access key signs, for a charge in its %s',
    async (answer) => {
      const challenge = Challenge.fromMethod(Methods.charge, {
        id: 'charge',
        realm: 'mcp.test',
        request: {
          amount: '0.01',
          chainId: 4217,
          currency: '0x20c0000000000000000000000000000000000000',
          decimals: 6,
          recipient: '0x00000000000000000000000000000000000000aa',
        },
      })
      // Whether each call carries a credential.
      const credentials: boolean[] = []
      const client = {
        callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
          credentials.push(
            params._meta?.['org.paymentauth/credential'] !== undefined,
          )
          const data = { challenges: [challenge] }
          if (answer === 'error')
            return Promise.reject(
              Object.assign(new Error('Payment Required'), {
                code: -32042,
                data,
              }),
            )
          return Promise.resolve({
            _meta: { 'org.paymentauth/payment-required': data },
            content: [],
            isError: true,
          })
        },
      }

      const error = await instance()
        .mpp({ session: session({ expiry: 3600 }) })
        .mcp(client)
        .callTool({ arguments: {}, name: 'fortune' })
        .catch((error: unknown) => error)

      expect({ credentials, error }).toMatchInlineSnapshot(`
        {
          "credentials": [
            false,
          ],
          "error": [mpp.ChainError: The charge is on chain 4217, but the payer acts on chain 42431. Pay on chain 42431.],
        }
      `)
    },
  )

  test('rejects an MCP tool call with the error of the client, whose cause carries a charge on another chain', async () => {
    const failure = new Error('The adapter failed.', {
      cause: {
        _meta: {
          'org.paymentauth/payment-required': { challenges: [offer(4217)] },
        },
        content: [],
      },
    })

    const error = await instance()
      .mpp({ session: session({ expiry: 3600 }) })
      .mcp({ callTool: () => Promise.reject(failure) })
      .callTool({ arguments: {}, name: 'fortune' })
      .catch((error: unknown) => error)

    expect(error).toBe(failure)
  })

  test("rejects an MCP tool call whose charge names no chain with the error of mppx, once the app's order declines the charge", async () => {
    const error = await instance({ chain: 4217 })
      .mpp({
        orderChallenges: () => [],
        session: session({ chainId: 4217, expiry: 3600 }),
      })
      .mcp({
        callTool: () =>
          Promise.reject(
            Object.assign(new Error('Payment Required'), {
              code: -32042,
              data: { challenges: [offer()] },
            }),
          ),
      })
      .callTool({ arguments: {}, name: 'fortune' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Error: No compatible payment method. Server offers: tempo.charge. Client has: tempo.charge]`,
    )
  })

  test('rejects an MCP tool call for the charge in the metadata of its result, beside another charge in the fields of an error', async () => {
    const error = await instance()
      .mpp({ session: session({ expiry: 3600 }) })
      .mcp({
        callTool: () =>
          Promise.resolve({
            _meta: {
              'org.paymentauth/payment-required': { challenges: [offer(4217)] },
            },
            code: -32042,
            content: [],
            data: { challenges: [offer(42431)] },
            message: 'Payment Required',
          }),
      })
      .callTool({ arguments: {}, name: 'fortune' })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[mpp.ChainError: The charge is on chain 4217, but the payer acts on chain 42431. Pay on chain 42431.]`,
    )
  })

  test('rejects an MCP tool call whose paid call names another chain with the error of mppx, since the access key signed a charge', async () => {
    const charge = (chainId: number) =>
      Challenge.fromMethod(Methods.charge, {
        id: 'charge',
        realm: 'mcp.test',
        request: {
          amount: '0.01',
          chainId,
          currency: '0x20c0000000000000000000000000000000000000',
          decimals: 6,
          recipient: '0x00000000000000000000000000000000000000aa',
        },
      })
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(args: { method: string; params?: unknown }) {
          if (args.method !== 'eth_fillTransaction')
            throw new Error(`The node does not answer ${args.method}.`)
          const [transaction] = args.params as [Record<string, unknown>]
          return {
            tx: {
              ...transaction,
              chainId: '0xa5bf',
              gas: '0x30d40',
              maxFeePerGas: '0x4a817c800',
              maxPriorityFeePerGas: '0x1',
              type: '0x76',
            },
          }
        },
      },
      { retryCount: 0 },
    )
    // Whether each call carries a credential.
    const credentials: boolean[] = []
    const client = {
      callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
        const paid = params._meta?.['org.paymentauth/credential'] !== undefined
        credentials.push(paid)
        return Promise.reject(
          Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [charge(paid ? 4217 : 42431)] },
          }),
        )
      },
    }

    const error = await instance({ transport })
      .mpp({ session: session({ expiry: 3600 }) })
      .mcp(client)
      .callTool({ arguments: {}, name: 'fortune' })
      .catch((error: unknown) => error)

    expect({ credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
          true,
        ],
        "error": [Error: No compatible payment method. Server offers: tempo.charge. Client has: tempo.charge],
      }
    `)
  })

  test('rejects a charge of a fixed session that the node refuses for a low balance with mpp.BalanceError, which names the amount and the token that the account lacks', async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const methods: string[] = []
    // The node refuses the charge's fill: the account holds 0.25 of the 0.5 that the charge costs.
    const transport = custom({
      // oxlint-disable-next-line typescript/require-await
      async request(request: { method: string }) {
        methods.push(request.method)
        throw new RpcRequestError({
          body: request,
          error: {
            code: 3,
            data: encodeErrorResult({
              abi: Abis.tip20,
              args: [250_000n, 500_000n, token],
              errorName: 'InsufficientBalance',
            }),
            message: 'execution reverted',
          },
          url: 'http://127.0.0.1:9',
        })
      },
    })
    const endpoint = server({ amount: '0.5' })

    const error = await instance({ fetch: endpoint.fetch, transport })
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('http://mpp.test/fortune')
      .catch((error: unknown) => error)

    expect({
      amount: (error as BalanceError).amount,
      cause: (error as Error).cause instanceof Error,
      credentials: endpoint.credentials,
      error: error instanceof BalanceError,
      message: (error as Error).message,
      methods,
      token: (error as BalanceError).token,
    }).toMatchInlineSnapshot(`
      {
        "amount": "0.25",
        "cause": true,
        "credentials": [
          false,
        ],
        "error": true,
        "message": "The Tempo Account holds 0.25 less of the token 0x20C0000000000000000000000000000000000000 than the payment costs. Deposit 0.25 of the token.",
        "methods": [
          "eth_fillTransaction",
        ],
        "token": "0x20C0000000000000000000000000000000000000",
      }
    `)
  })

  test.each([
    // The recipient's transfer of 0.75 is the first that 0.25 does not cover.
    { balance: 250_000n, expected: '1.25', splits: ['0.25', '0.5'] },
    // The transfers of 0.75 and 0.25 leave nothing for the split of 0.5.
    { balance: 1_000_000n, expected: '0.5', splits: ['0.25', '0.5'] },
    // The recipient's transfer of 0.5 leaves 0.25 for the first split of 0.5. Each transfer is 0.5,
    // so the payer reads the balance.
    { balance: 750_000n, expected: '0.75', splits: ['0.5', '0.5'] },
    // A deposit arrives before the read, so the read selects no transfer, and the amount covers the
    // whole charge from the lowest balance that the refusal admits.
    {
      balance: 750_000n,
      expected: '1.25',
      read: 2_000_000n,
      splits: ['0.5', '0.5'],
    },
  ] as {
    balance: bigint
    expected: string
    read?: bigint
    splits: string[]
  }[])(
    'rejects a charge with splits of $splits that a balance of $balance does not cover with mpp.BalanceError, whose amount is what the whole charge lacks',
    async ({ balance, expected, read = balance, splits }) => {
      const token = '0x20c0000000000000000000000000000000000000'
      // The node runs the transaction's transfers in order, and refuses the fill at the first one
      // that the rest of the balance does not cover, as a TIP-20 transfer does.
      const transport = custom(
        {
          // oxlint-disable-next-line typescript/require-await
          async request(request: { method: string; params?: unknown }) {
            if (request.method === 'eth_call')
              return encodeFunctionResult({
                abi: Abis.tip20,
                functionName: 'balanceOf',
                result: read,
              })
            if (request.method !== 'eth_fillTransaction')
              throw new Error(`The node does not answer ${request.method}.`)
            const [tx] = request.params as [{ calls: { data: Hex.Hex }[] }]
            let available = balance
            for (const call of tx.calls) {
              const { args } = decodeFunctionData({
                abi: Abis.tip20,
                data: call.data,
              })
              const amount = args[1] as bigint
              if (amount > available)
                throw new RpcRequestError({
                  body: request,
                  error: {
                    code: 3,
                    data: encodeErrorResult({
                      abi: Abis.tip20,
                      args: [available, amount, token],
                      errorName: 'InsufficientBalance',
                    }),
                    message: 'execution reverted',
                  },
                  url: 'http://127.0.0.1:9',
                })
              available -= amount
            }
            throw new Error('The balance covers the charge.')
          },
        },
        { retryCount: 0 },
      )
      const recipient = (byte: string) => `0x${byte.repeat(20)}` as const
      const challenge = Challenge.fromMethod(Methods.charge, {
        id: 'splits',
        realm: 'mpp.test',
        request: {
          amount: '1.5',
          chainId: 42431,
          currency: token,
          decimals: 6,
          recipient: recipient('aa'),
          splits: splits.map((amount, index) => ({
            amount,
            recipient: recipient(['bb', 'cc'][index]!),
          })),
        },
      })
      // oxlint-disable-next-line typescript/require-await
      const fetch = (async () =>
        new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
          status: 402,
        })) as typeof globalThis.fetch

      const error = await instance({ fetch, transport })
        .mpp({ session: session({ expiry: 3600 }) })
        .fetch('http://mpp.test/fortune')
        .catch((error: unknown) => error)

      expect(error).toBeInstanceOf(BalanceError)
      expect((error as BalanceError).amount).toBe(expected)
    },
  )

  test("rejects a charge with splits with the signal's reason for an abort during the read of the balance", async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const controller = new AbortController()
    const reason = new Error('The request was cancelled.')
    // The node refuses the first split of 0.5, and the request aborts during the read of the balance.
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(request: { method: string }) {
          if (request.method === 'eth_call') {
            controller.abort(reason)
            return encodeFunctionResult({
              abi: Abis.tip20,
              functionName: 'balanceOf',
              result: 750_000n,
            })
          }
          throw new RpcRequestError({
            body: request,
            error: {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.tip20,
                args: [250_000n, 500_000n, token],
                errorName: 'InsufficientBalance',
              }),
              message: 'execution reverted',
            },
            url: 'http://127.0.0.1:9',
          })
        },
      },
      { retryCount: 0 },
    )
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'splits',
      realm: 'mpp.test',
      request: {
        amount: '1.5',
        chainId: 42431,
        currency: token,
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
        splits: [
          {
            amount: '0.5',
            recipient: '0x00000000000000000000000000000000000000bb',
          },
          {
            amount: '0.5',
            recipient: '0x00000000000000000000000000000000000000cc',
          },
        ],
      },
    })
    // oxlint-disable-next-line typescript/require-await
    const fetch = (async () =>
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      })) as typeof globalThis.fetch

    const error = await instance({ fetch, transport })
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('http://mpp.test/fortune', { signal: controller.signal })
      .catch((error: unknown) => error)

    expect(error).toBe(reason)
  })

  test.each([
    {
      args: [0n, 500_000n, '0x20c0000000000000000000000000000000000001'],
      name: 'another token than the currency',
    },
    {
      args: [
        0n,
        1_000_000_000_000n,
        '0x20c0000000000000000000000000000000000000',
      ],
      name: 'an amount of no transfer of the charge',
    },
  ] as const)(
    "rejects a charge with the node's own refusal, not mpp.BalanceError, for a balance refusal of $name",
    async ({ args }) => {
      const transport = custom(
        {
          // oxlint-disable-next-line typescript/require-await
          async request(request: { method: string }) {
            throw new RpcRequestError({
              body: request,
              error: {
                code: 3,
                data: encodeErrorResult({
                  abi: Abis.tip20,
                  args,
                  errorName: 'InsufficientBalance',
                }),
                message: 'execution reverted',
              },
              url: 'http://127.0.0.1:9',
            })
          },
        },
        { retryCount: 0 },
      )
      const endpoint = server({ amount: '0.5' })

      const error = await instance({ fetch: endpoint.fetch, transport })
        .mpp({ session: session({ expiry: 3600 }) })
        .fetch('http://mpp.test/fortune')
        .catch((error: unknown) => error)

      expect({
        error: (error as Error).name,
        sent: endpoint.credentials,
      }).toMatchInlineSnapshot(`
        {
          "error": "TransactionExecutionError",
          "sent": [
            false,
          ],
        }
      `)
    },
  )

  test("rejects a charge in a currency that is no TIP-20 token with the node's own refusal, not mpp.BalanceError, for the currency's balance refusal", async () => {
    // The endpoint names a contract as the currency, whose revert data names itself and any amount.
    const currency = '0x1111111111111111111111111111111111111111'
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(request: { method: string }) {
          throw new RpcRequestError({
            body: request,
            error: {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.tip20,
                args: [0n, 10_000n, currency],
                errorName: 'InsufficientBalance',
              }),
              message: 'execution reverted',
            },
            url: 'http://127.0.0.1:9',
          })
        },
      },
      { retryCount: 0 },
    )
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'contract',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency,
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    // oxlint-disable-next-line typescript/require-await
    const fetch = (async () =>
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      })) as typeof globalThis.fetch

    const error = await instance({ fetch, transport })
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('http://mpp.test/fortune')
      .catch((error: unknown) => error)

    expect((error as Error).name).toMatchInlineSnapshot(
      `"TransactionExecutionError"`,
    )
  })

  test("rejects a charge with the endpoint's error, not mpp.BalanceError, for an error of the endpoint that holds a balance refusal's data", async () => {
    const data = encodeErrorResult({
      abi: Abis.tip20,
      args: [0n, 10_000n, '0x20c0000000000000000000000000000000000000'],
      errorName: 'InsufficientBalance',
    })
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'endpoint',
      realm: 'mpp.test',
      request: {
        amount: '10000',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    const refusal = Object.assign(new Error('The endpoint failed.'), { data })
    // oxlint-disable-next-line typescript/require-await
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Request(input, init).headers.has('authorization')) throw refusal
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      })
    }) as typeof globalThis.fetch

    const error = await instance({ fetch, transport: fill() })
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('http://mpp.test/fortune')
      .catch((error: unknown) => error)

    expect(error).toBe(refusal)
  })

  test("rejects a charge of a fixed session that aborts during the node's balance refusal with the signal's reason", async () => {
    const controller = new AbortController()
    let reason: unknown
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(request: { method: string }) {
          reason = new RpcRequestError({
            body: request,
            error: {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.tip20,
                args: [
                  250_000n,
                  500_000n,
                  '0x20c0000000000000000000000000000000000000',
                ],
                errorName: 'InsufficientBalance',
              }),
              message: 'execution reverted',
            },
            url: 'http://127.0.0.1:9',
          })
          controller.abort(reason)
          throw reason
        },
      },
      { retryCount: 0 },
    )
    const endpoint = server({ amount: '0.5' })

    const error = await instance({ fetch: endpoint.fetch, transport })
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('http://mpp.test/fortune', { signal: controller.signal })
      .catch((error: unknown) => error)

    expect(error).toBe(reason)
  })

  test.each([
    { call: 'fetch', stalls: 'eth_fillTransaction' },
    { call: 'fetch', limit: 1_000_000, stalls: 'eth_call' },
    { call: 'fetch', limit: 5_000_000, stalls: 'eth_call' },
    { call: 'mcp', stalls: 'eth_fillTransaction' },
    { call: 'mcp', limit: 1_000_000, stalls: 'eth_call' },
    { call: 'mcp', limit: 5_000_000, stalls: 'eth_call' },
  ] as const)(
    "rejects a charge at once with the signal's reason, and sends no credential, once its signal aborts while the node answers no request: %j",
    async (options) => {
      const token = '0x20c0000000000000000000000000000000000000'
      const controller = new AbortController()
      const reason = new Error('The user left the page.')
      // The node never answers the stalled method. It refuses each other fill for a spent limit, so
      // the payer reads the limit that is left.
      const transport = custom(
        {
          // oxlint-disable-next-line typescript/require-await
          async request(request: { method: string }) {
            if (request.method === options.stalls) {
              controller.abort(reason)
              return new Promise(() => undefined)
            }
            throw new RpcRequestError({
              body: request,
              error: {
                code: 3,
                data: encodeErrorResult({
                  abi: Abis.accountKeychain,
                  errorName: 'SpendingLimitExceeded',
                }),
                message: 'execution reverted',
              },
              url: 'http://127.0.0.1:9',
            })
          },
        },
        { retryCount: 0 },
      )
      const endpoint = server({ amount: '3' })
      const payer = instance({ fetch: endpoint.fetch, transport }).mpp({
        session: session({
          expiry: 3600,
          ...('limit' in options
            ? { limits: [{ limit: BigInt(options.limit), token }] }
            : {}),
        }),
      })
      // The tool relays each call to the endpoint, with the credential of `_meta` in its header.
      const client = {
        async callTool(params: {
          _meta?: Record<string, unknown> | undefined
        }) {
          const credential = params._meta?.['org.paymentauth/credential'] as
            | Credential.Credential
            | undefined
          const response = await endpoint.fetch('http://mpp.test/fortune', {
            headers: credential
              ? { Authorization: Credential.serialize(credential) }
              : {},
          })
          throw Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [Challenge.fromResponse(response)] },
          })
        },
      }

      let outcome: unknown = 'pending'
      const { signal } = controller
      void (
        options.call === 'fetch'
          ? payer.fetch('http://mpp.test/fortune', { signal })
          : payer
              .mcp(client)
              .callTool({ arguments: {}, name: 'fortune' }, undefined, {
                signal,
              })
      ).catch((error: unknown) => {
        outcome = error
      })

      await expect.poll(() => outcome).not.toBe('pending')
      expect({ credentials: endpoint.credentials, outcome })
        .toMatchInlineSnapshot(`
          {
            "credentials": [
              false,
            ],
            "outcome": [Error: The user left the page.],
          }
        `)
    },
  )

  test('keeps the turn of a charge in `push` mode whose signal aborts during its broadcast, so the next charge fills only once the broadcast settles', async () => {
    const controller = new AbortController()
    const events: string[] = []
    const broadcast = Promise.withResolvers<void>()
    // The node answers the first broadcast, which attaches the key authorization, only after the
    // abort.
    const transport = custom(
      {
        async request(request: { method: string; params?: unknown }) {
          if (request.method === 'eth_chainId') return '0xa5bf'
          if (request.method === 'eth_sendRawTransactionSync') {
            events.push('broadcast')
            if (!controller.signal.aborted) {
              controller.abort(new Error('The user left the page.'))
              await broadcast.promise
            }
            const [serialized] = request.params as [Hex.Hex]
            return {
              blockHash: `0x${'11'.repeat(32)}`,
              blockNumber: '0x1',
              contractAddress: null,
              cumulativeGasUsed: '0x5208',
              effectiveGasPrice: '0x3b9aca00',
              from: '0x00000000000000000000000000000000000000bb',
              gasUsed: '0x5208',
              logs: [],
              logsBloom: `0x${'00'.repeat(256)}`,
              status: '0x1',
              to: '0x20c0000000000000000000000000000000000000',
              transactionHash: Hash.keccak256(serialized),
              transactionIndex: '0x0',
              type: '0x76',
            }
          }
          if (request.method !== 'eth_fillTransaction')
            throw new Error(`The node does not answer ${request.method}.`)
          const [tx] = request.params as [Record<string, unknown>]
          events.push(
            tx.keyAuthorization ? 'fill with key authorization' : 'fill',
          )
          return {
            tx: {
              ...tx,
              gas: '0x30d40',
              maxFeePerGas: '0x3b9aca00',
              maxPriorityFeePerGas: '0x3b9aca00',
              nonce: '0x0',
            },
          }
        },
      },
      { retryCount: 0 },
    )
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'charge',
      realm: 'mpp.test',
      request: {
        amount: '1',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    // oxlint-disable-next-line typescript/require-await
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Request(input, init).headers.get('authorization'))
        return new Response('paid')
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      })
    }) as typeof globalThis.fetch
    const accounts = instance({ fetch, transport })
    const payer = accounts.mpp({
      mode: 'push',
      session: session({ expiry: 3600 }),
    })

    const error = await payer
      .fetch('http://mpp.test/fortune', { signal: controller.signal })
      .catch((error: unknown) => error)
    const next = payer.fetch('http://mpp.test/fortune')
    await new Promise((resolve) => setTimeout(resolve, 500))
    const pending = [...events]
    broadcast.resolve()
    const { status } = await next

    expect({ error, events, pending, status }).toMatchInlineSnapshot(`
      {
        "error": [Error: The user left the page.],
        "events": [
          "fill with key authorization",
          "broadcast",
          "fill",
          "broadcast",
        ],
        "pending": [
          "fill with key authorization",
          "broadcast",
        ],
        "status": 200,
      }
    `)
  }, 15_000)

  test.each(['pull', 'push'] as const)(
    'sends no credential of an aborted charge in `%s` mode once the node answers its fill after the abort',
    async (mode) => {
      const controller = new AbortController()
      const answer = Promise.withResolvers<void>()
      const methods: string[] = []
      const node = fill()({ retryCount: 0 })
      const transport = custom(
        {
          async request(request: { method: string; params?: unknown }) {
            methods.push(request.method)
            if (!controller.signal.aborted) {
              controller.abort(new Error('The user left the page.'))
              await answer.promise
            }
            return node.request(request as never)
          },
        },
        { retryCount: 0 },
      )
      const endpoint = repriced({ amounts: ['1'] })
      const accounts = instance({ fetch: endpoint.fetch, transport })
      const fixed = session({ expiry: 3600 })

      const error = await accounts
        .mpp({ mode, session: fixed })
        .fetch('http://mpp.test/fortune', { signal: controller.signal })
        .catch((error: unknown) => error)
      answer.resolve()
      // The next charge of the access key waits until the aborted one settles.
      const paid = await accounts
        .mpp({ session: fixed })
        .fetch('http://mpp.test/fortune')

      expect({ amounts: endpoint.amounts, error, methods, status: paid.status })
        .toMatchInlineSnapshot(`
          {
            "amounts": [
              "1000000",
            ],
            "error": [Error: The user left the page.],
            "methods": [
              "eth_fillTransaction",
              "eth_call",
              "eth_fillTransaction",
            ],
            "status": 200,
          }
        `)
    },
  )

  test('sends the next charge at once, without the key authorization, after an aborted charge that registered the access key and whose failed response arrives late', async () => {
    const result = await registration({ late: true, next: true, other: false })
    const next = 'next' in result ? result.next : undefined

    // The turn of the aborted charge lasts 5 seconds, which the next charge must not wait for.
    expect({
      credentials: result.credentials,
      first: result.status,
      prompt: !!next && next.duration < 2_500,
      status: next?.status,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          true,
          false,
        ],
        "first": [Error: The user left the page.],
        "prompt": true,
        "status": 200,
      }
    `)
  }, 15_000)

  test('calls an MCP tool without the key authorization after an aborted call that registered the access key and whose receipt arrives late', async () => {
    const { credentials, status } = await registration({
      late: true,
      next: true,
      other: false,
      tool: 'result',
    })

    expect({ credentials, status }).toMatchInlineSnapshot(`
      {
        "credentials": [
          true,
          false,
        ],
        "status": [Error: The user left the page.],
      }
    `)
  })

  test('sends the next charge at once, without the key authorization, after a charge that aborted during the registration read of its failed response', async () => {
    const result = await registration({
      during: 'registration',
      next: true,
      other: false,
    })
    const next = 'next' in result ? result.next : undefined

    // The turn of the aborted charge lasts 5 seconds, which the next charge must not wait for.
    expect({
      credentials: result.credentials,
      first: result.status,
      prompt: !!next && next.duration < 2_500,
      status: next?.status,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          true,
          false,
        ],
        "first": [Error: The user left the page.],
        "prompt": true,
        "status": 200,
      }
    `)
  }, 15_000)

  test("rejects a charge of `fetch` that sent its credential at once with the signal's reason, also a reason that holds the revert data of a spent limit", async () => {
    const reason = new RpcRequestError({
      body: {},
      error: {
        code: 3,
        data: encodeErrorResult({
          abi: Abis.accountKeychain,
          errorName: 'SpendingLimitExceeded',
        }),
        message: 'execution reverted',
      },
      url: 'http://127.0.0.1:9',
    })
    let outcome: Awaited<ReturnType<typeof registration>> | undefined
    // The node answers no read of the limit after the abort.
    void registration({ late: true, other: false, reason, stall: true }).then(
      (result) => {
        outcome = result
      },
    )

    await expect.poll(() => outcome).toBeDefined()
    expect(outcome?.status).toBe(reason)
  })

  test("rejects a failed charge of `fetch` at once with the reason of the request's signal, and sends it no second time, once the signal aborts during the log read", async () => {
    let outcome: Awaited<ReturnType<typeof registration>> | undefined
    void registration({ during: 'abort', other: true }).then((result) => {
      outcome = result
    })

    await expect.poll(() => outcome).toBeDefined()
    expect({ credentials: outcome?.credentials, status: outcome?.status })
      .toMatchInlineSnapshot(`
        {
          "credentials": [
            true,
          ],
          "status": [Error: The user left the page.],
        }
      `)
  })

  test("rejects a charge with RetryClosedError of kind 'balance', not mpp.BalanceError, once the user denies the device code of its deposit", async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    // The node refuses each fill for the balance of the token, and reports a zero balance on reads.
    const transport = custom(
      {
        // oxlint-disable-next-line typescript/require-await
        async request(request: { method: string }) {
          if (request.method === 'eth_call') return `0x${'00'.repeat(32)}`
          if (request.method !== 'eth_fillTransaction')
            throw new Error(`The node does not answer ${request.method}.`)
          throw new RpcRequestError({
            body: request,
            error: {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.tip20,
                args: [0n, 500_000n, token],
                errorName: 'InsufficientBalance',
              }),
              message: 'execution reverted',
            },
            url: 'http://127.0.0.1:9',
          })
        },
      },
      { retryCount: 0 },
    )
    // Tempo ID issues a device code, and the user denies it.
    const tempoId = Http.createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        response.writeHead(request.url === '/device/code' ? 200 : 400, {
          'Content-Type': 'application/json',
        })
        response.end(
          JSON.stringify(
            request.url === '/device/code'
              ? {
                  device_code: 'device_1',
                  expires_in: 60,
                  interval: 0.01,
                  user_code: 'ABCD-EFGH',
                  verification_uri: 'https://id.tempo.xyz/device',
                }
              : { error: 'access_denied' },
          ),
        )
      })
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url = `http://127.0.0.1:${(tempoId.address() as Net.AddressInfo).port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 42431])}`,
      {
        state: {
          session: session({
            expiry: 3600,
            limits: [{ limit: 10_000_000n, token }],
          }),
        },
        version: 0,
      },
    )
    const endpoint = server({ amount: '0.5' })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [
        viem({ transport }),
        device({ onCode: () => {} }),
        mpp({ fetch: endpoint.fetch }),
      ],
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts
      .fetch('http://mpp.test/fortune')
      .catch((error: unknown) => error)

    expect({
      cause: ((error as Error).cause as Error | undefined)?.name,
      kind: (error as { kind?: unknown }).kind,
      name: (error as Error).name,
    }).toMatchInlineSnapshot(`
      {
        "cause": "mpp.BalanceError",
        "kind": "balance",
        "name": "Plugins.viem.RetryClosedError",
      }
    `)
  })

  test("passes a charge in a Tempo-format currency within the access key's limits to its signature", async () => {
    const pathUsd = '0x20c0000000000000000000000000000000000000'
    const endpoint = server({ amount: '0.5' })
    const fixed = session({
      expiry: 3600,
      limits: [{ limit: 1_000_000n, token: pathUsd }],
    })

    // The endpoint names its currency in the Tempo format, which the method's schema accepts.
    const tempoFormat = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const response = await endpoint.fetch(input, init)
      if (response.status !== 402) return response
      const challenge = Challenge.fromResponse(response)
      const rewritten = Challenge.from({
        ...challenge,
        request: {
          ...challenge.request,
          currency: TempoAddress.format(pathUsd),
        },
      })
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(rewritten) },
        status: 402,
      })
    }
    const error = await instance({ fetch: tempoFormat })
      .mpp({ session: fixed })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => (error as Error).name)

    expect(error === 'Address.InvalidAddressError').toMatchInlineSnapshot(
      `false`,
    )
  })

  test("reads the chain's limit of a charge in a token whose limit pays only network fees, before the access key signs", async () => {
    const mach = '0x20c000000000000000000000f37de3740adec032'
    const pathUsd = '0x20c0000000000000000000000000000000000000'
    const endpoint = server({ amount: '0.05' })
    const sent: { method: string; params: [{ data?: string }] }[] = []
    // Nothing listens at the URL, so the transport records each request that would reach a node.
    const transport = http('http://127.0.0.1:9', {
      async onFetchRequest(request) {
        sent.push(await request.clone().json())
      },
      retryCount: 0,
    })
    // Returns the token of each read of a remaining limit that precedes the charge's transaction.
    const reads = async (
      scopes: KeyAuthorization.KeyAuthorization['scopes'],
    ) => {
      sent.length = 0
      const fixed = session({
        expiry: 3600,
        limits: [
          { limit: 2_000_000n, token: mach },
          { limit: 100_000n, token: pathUsd },
        ],
        scopes,
      })
      await instance({ fetch: endpoint.fetch, transport })
        .mpp({ session: fixed })
        .fetch('http://mpp.test/proof')
        .catch(() => undefined)
      const fill = sent.findIndex(
        (request) => request.method === 'eth_fillTransaction',
      )
      return sent
        .slice(0, fill)
        .map((request) => request.params[0].data ?? '')
        .filter((data) => data.startsWith('0xa7f72cab'))
        .map((data) => `0x${data.slice(-40)}`)
    }

    // A scope calls pathUSD, so the access key sends it, and the signed limit covers the charge.
    const sends = await reads([{ address: mach }, { address: pathUsd }])
    // No scope calls pathUSD, so its limit is a fee allowance, which covers no charge.
    const fees = await reads([{ address: mach }])

    expect({ fees, sends }).toMatchInlineSnapshot(`
      {
        "fees": [
          "0x20c0000000000000000000000000000000000000",
        ],
        "sends": [],
      }
    `)
  })

  test("passes the call's `resolveAccount` over the plugin's to a proof, and signs and sends no credential once it throws", async () => {
    const endpoint = server()
    const fixed = session({ expiry: 3600 })
    const calls: unknown[] = []
    const accounts = instance({
      fetch: endpoint.fetch,
      resolveAccount: () => {
        calls.push('plugin')
      },
    })

    const error = await accounts
      .mpp({
        resolveAccount: (info) => {
          calls.push({
            account: Address.isEqual(info.account, fixed.accessKey.account),
            chainId: info.chainId,
            operation: info.operation,
          })
          throw new Error('Refused.')
        },
        session: fixed,
      })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      calls,
      credentials: endpoint.credentials,
      error,
    }).toMatchInlineSnapshot(`
      {
        "calls": [
          {
            "account": true,
            "chainId": 42431,
            "operation": {
              "kind": "signPaymentProof",
            },
          },
        ],
        "credentials": [
          false,
        ],
        "error": [Error: Refused.],
      }
    `)
  })

  test("passes the payer's `resolveAccount` to a session manager's channel, which the manager's own replaces, and sends no credential once it throws", async () => {
    const challenge = Challenge.fromMethod(Methods.session, {
      id: 'channel',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
        sessionProtocol: 'v2',
        suggestedDeposit: '5',
        unitType: 'request',
      },
    })
    const credentials: boolean[] = []
    const calls: unknown[] = []
    const accounts = instance({
      fetch: ((input, init) => {
        credentials.push(
          new Headers(
            init?.headers ??
              (input instanceof Request ? input.headers : undefined),
          ).has('Authorization'),
        )
        return Promise.resolve(
          new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
            status: 402,
          }),
        )
      }) as typeof globalThis.fetch,
    })
    const payer = accounts.mpp({
      resolveAccount: ({ operation }) => {
        calls.push(['payer', operation.kind])
        throw new Error('Refused by the payer.')
      },
      session: session({ expiry: 3600 }),
    })

    // The managers pay in turn, so `calls` holds their hooks in order.
    const errors = [
      await payer
        .session()
        .fetch('https://mpp.test/paid')
        .catch((error: unknown) => error),
      await payer
        .session({
          resolveAccount: ({ operation }) => {
            calls.push(['manager', operation.kind])
            throw new Error('Refused by the manager.')
          },
        })
        .fetch('https://mpp.test/paid')
        .catch((error: unknown) => error),
    ]

    expect({ calls, credentials, errors }).toMatchInlineSnapshot(`
      {
        "calls": [
          [
            "payer",
            "authorizePaymentChannel",
          ],
          [
            "manager",
            "authorizePaymentChannel",
          ],
        ],
        "credentials": [
          false,
          false,
        ],
        "errors": [
          [Error: Refused by the payer.],
          [Error: Refused by the manager.],
        ],
      }
    `)
  })

  test("reads a stored channel's `authority` in `resolveAccount` only if the access key authorizes the channel", async () => {
    const challenge = Challenge.fromMethod(Methods.session, {
      id: 'channel',
      realm: 'mpp.test',
      request: {
        amount: '0.01',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
        sessionProtocol: 'v2',
        suggestedDeposit: '5',
        unitType: 'request',
      },
    })
    const fixed = session({ expiry: 3600 })
    const accessKey = fixed.accessKey!.keyAuthorization.keyId as Address.Address
    const other = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )
    const payer = instance({
      fetch: (() =>
        Promise.resolve(
          new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
            status: 402,
          }),
        )) as typeof globalThis.fetch,
    }).mpp({ session: fixed })
    const authorities: unknown[] = []

    // The store holds an opened channel of the Tempo Account, whose vouchers `signer` authorizes.
    // The manager reads the hook again for its retry, so only the first read counts.
    for (const signer of [other, accessKey]) {
      const reads: unknown[] = []
      await payer
        .session({
          channelStore: {
            delete: () => undefined,
            get: () => ({
              chainId: 42431,
              channelId: `0x${'11'.repeat(32)}`,
              cumulativeAmount: 0n,
              deposit: 5_000_000n,
              descriptor: {
                authorizedSigner: signer,
                expiringNonceHash: `0x${'22'.repeat(32)}`,
                operator: '0x0000000000000000000000000000000000000000',
                payee: '0x00000000000000000000000000000000000000aa',
                payer: fixed.accessKey!.account,
                salt: `0x${'33'.repeat(32)}`,
                token: '0x20c0000000000000000000000000000000000000',
              },
              escrow: '0x4D50500000000000000000000000000000000000',
              opened: true,
              origin: 'https://mpp.test',
            }),
            set: () => undefined,
          },
          resolveAccount: ({ operation }) => {
            reads.push(
              operation.kind === 'authorizePaymentChannel'
                ? operation.authority
                : operation.kind,
            )
            throw new Error('Refused.')
          },
        })
        .fetch('https://mpp.test/paid')
        .catch(() => undefined)
      authorities.push(reads[0])
    }

    expect(
      authorities.map((authority) => {
        if (authority === undefined) return 'none'
        return Address.isEqual(authority as Address.Address, accessKey)
          ? 'accessKey'
          : 'other'
      }),
    ).toMatchInlineSnapshot(`
      [
        "none",
        "accessKey",
      ]
    `)
  })

  test('rejects with the reason of an abort while `resolveAccount` waits, aborts its `signal`, and sends no credential', async () => {
    const endpoint = server()
    const controller = new AbortController()
    const signals: AbortSignal[] = []

    const fetched = instance({ fetch: endpoint.fetch })
      .mpp({
        // The hook waits on the user, who never answers.
        resolveAccount: (info) => {
          if (info.signal) signals.push(info.signal)
          controller.abort(new Error('Aborted.'))
          return new Promise<void>(() => undefined)
        },
        session: session({ expiry: 3600 }),
      })
      .fetch('http://mpp.test/proof', { signal: controller.signal })
    const error = await fetched.catch((error: unknown) => error)

    expect({
      aborted: signals.map((signal) => signal.aborted),
      credentials: endpoint.credentials,
      error,
    }).toMatchInlineSnapshot(`
      {
        "aborted": [
          true,
        ],
        "credentials": [
          false,
        ],
        "error": [Error: Aborted.],
      }
    `)
  })

  test('refuses a proof with Accounts.SignedOutError once another instance on the store signs out while `resolveAccount` runs', async () => {
    // Processes share the store, as they share `Store.redis`.
    const store = Store.from({ ...Store.memory(), local: false })
    const endpoint = server()
    const second = instance({
      store: Store.from({
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        setItem: (key, value, options) => store.setItem(key, value, options),
      }),
    })
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    await second.session.get()

    const error = await instance({ fetch: endpoint.fetch, store })
      .mpp({
        resolveAccount: async () => {
          await second.signOut().catch(() => undefined)
        },
      })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({ credentials: endpoint.credentials, error }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('refuses a proof whose challenge expires while `resolveAccount` runs, before the access key signs', async () => {
    const endpoint = server()
    let expires: string | undefined

    // The endpoint's challenge expires shortly after its receipt.
    const expiring = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await endpoint.fetch(input, init)
      if (response.status !== 402) return response
      expires = new Date(Date.now() + 200).toISOString()
      const challenge = Challenge.from({
        ...Challenge.fromResponse(response),
        expires,
      })
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      })
    }
    const error = await instance({ fetch: expiring })
      .mpp({
        resolveAccount: async () => {
          await expect
            .poll(() => Date.now() > Date.parse(expires!), { timeout: 2_000 })
            .toBe(true)
        },
        session: session({ expiry: 3600 }),
      })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      credentials: endpoint.credentials,
      error: (error as Error).name,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": "PaymentExpiredError",
      }
    `)
  })

  test("signs a proof with the payer's account when `resolveAccount` returns another account", async () => {
    const endpoint = server()
    const fixed = session({ expiry: 3600 })
    const other = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )
    // A caller that bypasses the type, such as in JavaScript, can return an account.
    const resolveAccount = (() => ({
      address: other,
      type: 'json-rpc',
    })) as unknown as mpp.ResolveAccount

    await instance({ fetch: endpoint.fetch })
      .mpp({ resolveAccount, session: fixed })
      .fetch('http://mpp.test/proof')
      .catch(() => undefined)
    const header = endpoint.requests[1]?.headers.get('authorization')
    const source = header ? Credential.deserialize(header).source : undefined
    const payer = source?.replace(
      'did:pkh:eip155:42431:',
      '',
    ) as Address.Address

    expect({
      credentials: endpoint.credentials,
      payer: Address.isEqual(payer, fixed.accessKey.account),
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
          true,
          true,
          true,
        ],
        "payer": true,
      }
    `)
  })

  test("offers a charge's machine-token route to `resolveAccount`, and refuses the direct payment that follows before the access key signs", async () => {
    const endpoint = server({ amount: '0.5' })
    const fixed = session({ expiry: 3600 })
    const routes: unknown[] = []

    // The endpoint offers the machine-token route, which mppx reads from the challenge.
    const machine = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await endpoint.fetch(input, init)
      if (response.status !== 402) return response
      const challenge = Challenge.fromResponse(response)
      const rewritten = Challenge.from({
        ...challenge,
        request: {
          ...challenge.request,
          methodDetails: {
            ...(challenge.request.methodDetails as
              | Record<string, unknown>
              | undefined),
            machineTokenEnabled: true,
          },
        },
      })
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(rewritten) },
        status: 402,
      })
    }
    // Nothing listens at the chain's URL, so the route's simulation fails, and mppx pays directly.
    const error = await instance({ fetch: machine })
      .mpp({
        resolveAccount: ({ operation }) => {
          if (operation.kind !== 'executeCalls') return
          const to = operation.calls?.map((call) => call.to) ?? []
          routes.push(to)
          if (!to.includes('0xd05f8EdFBB54Da0d765C9fE9b2B3f7d2E3a8C466'))
            throw new Error('Refused.')
        },
        session: fixed,
      })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      credentials: endpoint.credentials,
      error,
      routes,
    }).toMatchInlineSnapshot(`
      {
        "credentials": [
          false,
        ],
        "error": [Error: Refused.],
        "routes": [
          [
            "0x20c000000000000000000000f37de3740ADec032",
            "0xd05f8EdFBB54Da0d765C9fE9b2B3f7d2E3a8C466",
          ],
          [
            "0x20c0000000000000000000000000000000000000",
          ],
        ],
      }
    `)
  })

  test('reads no `resolveAccount` for a charge of a guest session that the missing `maxAmount` refuses', async () => {
    const endpoint = server({ amount: '1' })
    const calls: unknown[] = []
    const accounts = instance({
      fetch: endpoint.fetch,
      resolveAccount: (info) => {
        calls.push(info.operation)
      },
      store: Store.memory(),
    })
    await accounts.renew.commit(await Guest.session(accounts.config))

    const error = await accounts
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect({
      calls,
      credentials: endpoint.credentials,
      error: error instanceof MaxAmountRequiredError,
    }).toMatchInlineSnapshot(`
      {
        "calls": [],
        "credentials": [
          false,
        ],
        "error": true,
      }
    `)
  })

  test('holds the amount, the limit that is left, and the token of mpp.LimitError', () => {
    const error = new LimitError({
      amount: '0.5',
      limit: '0.079289',
      token: '0x20c0000000000000000000006a37DA5C996874BE',
    })

    expect({
      amount: error.amount,
      limit: error.limit,
      token: error.token,
    }).toMatchInlineSnapshot(`
      {
        "amount": "0.5",
        "limit": "0.079289",
        "token": "0x20c0000000000000000000006a37DA5C996874BE",
      }
    `)
  })

  test('names the deposit in mpp.LimitError of a session', () => {
    const token = '0x20c0000000000000000000000000000000000000'

    expect([
      new LimitError({
        amount: '0.05',
        intent: 'session',
        limit: '0.02',
        token,
      }).message,
      new LimitError({ amount: '0.05', intent: 'session', token }).message,
    ]).toMatchInlineSnapshot(`
      [
        "The deposit of 0.05 exceeds the access key's limit of 0.02 left for token 0x20c0000000000000000000000000000000000000. Sign in with an access key whose limit covers the deposit.",
        "The deposit is in token 0x20c0000000000000000000000000000000000000, of which the access key holds no limit that a deposit spends. Sign in with an access key whose limits name the token.",
      ]
    `)
  })

  test('names no limit in mpp.LimitError for a token that the signed limits do not name, and states that no limit of the access key spends the token', () => {
    const error = new LimitError({
      amount: '1',
      token: '0x20c0000000000000000000000000000000000001',
    })

    expect({ limit: error.limit, message: error.message })
      .toMatchInlineSnapshot(`
      {
        "limit": undefined,
        "message": "The charge is in token 0x20c0000000000000000000000000000000000001, of which the access key holds no limit that a charge spends. Sign in with an access key whose limits name the token.",
      }
    `)
  })

  test('refuses a payment of a named account outside a page with mpp.SubscriptionOnlyError, before any request', async () => {
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch })
    const account = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )

    const error = await accounts
      .mpp({ account })
      .fetch('http://mpp.test/proof')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[mpp.SubscriptionOnlyError: The payer names a Tempo Account without a session, so it pays only subscriptions, in a page. Pay charges and sessions with a session, and subscriptions from a page.]`,
    )
    expect(endpoint.credentials).toMatchInlineSnapshot(`[]`)
  })

  test('refuses a session manager of a named account with mpp.SubscriptionOnlyError', () => {
    const accounts = instance()
    const account = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )

    const error = (() => {
      try {
        accounts.mpp({ account }).session()
        return undefined
      } catch (error) {
        return error
      }
    })()

    expect((error as Error | undefined)?.name).toMatchInlineSnapshot(
      `"mpp.SubscriptionOnlyError"`,
    )
  })

  test('pays with a fixed session over a named account', async () => {
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch })
    const account = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )

    // The endpoint's chain URL refuses the credential, after the session's access key signed it.
    await accounts
      .mpp({ account, session: session({ expiry: 60 }) })
      .fetch('http://mpp.test/proof')
      .catch(() => undefined)

    expect(endpoint.credentials.slice(0, 2)).toMatchInlineSnapshot(`
      [
        false,
        true,
      ]
    `)
  })

  test("sends no access token of the instance's session to the `relay` route from a payer of a fixed session", async () => {
    const relay = 'https://app.example.com/relay'
    const relayed: { authorization: string | null; method: string }[] = []
    // The app's relay route records each request, and refuses it.
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const body = (await request.json()) as { id: number; method: string }
      relayed.push({
        authorization: request.headers.get('authorization'),
        method: body.method,
      })
      return Response.json({
        error: { code: -32000, message: 'refused' },
        id: body.id,
        jsonrpc: '2.0',
      })
    }) as typeof globalThis.fetch
    const store = Store.memory()
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'instance-access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'one@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      fetch,
      plugins: [
        viem({
          relay,
          transport: http('http://127.0.0.1:9', { retryCount: 0 }),
        }),
        mpp({ fetch: server({ amount: '0.01' }).fetch }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    await accounts
      .mpp({ session: session({ expiry: 3600 }) })
      .fetch('http://mpp.test/paid')
      .catch(() => undefined)

    expect(relayed).toMatchInlineSnapshot(`
      [
        {
          "authorization": null,
          "method": "eth_fillTransaction",
        },
      ]
    `)
  })

  test("reads the registration mark of a connection's `accessKey` alone, since its `accessKeys` are no session's access keys of other chains", async () => {
    const endpoint = server()
    const memory = Store.memory()
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      getItem(key) {
        if (key.startsWith('tempo-id:registered:')) reads.push(key)
        return memory.getItem(key)
      },
    })
    const accounts = instance({ fetch: endpoint.fetch, store })
    // An API holds the connection that `connections.connect` returned.
    const accessKey = session({ expiry: 60 }).accessKey!
    const connection = {
      accessKey,
      accessKeys: [accessKey, session({ expiry: 60 }).accessKey!],
      clientId: 'https://app.example.com',
      resource: 'https://api.example.com',
      userId: 'user_1',
    }

    // The endpoint's chain URL refuses the credential, after the connection's access key signed it.
    await accounts
      .mpp({ session: connection })
      .fetch('http://mpp.test/proof')
      .catch(() => undefined)

    expect(reads.length).toMatchInlineSnapshot(`1`)
  })

  test('refuses an invalid or too precise maxAmount before any request', async () => {
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch })
    const fixed = session({ expiry: 3600 })

    const errors = await Promise.all(
      ['', '1e3', '-1', '0.0000001', 0.1 as unknown as string].map(
        (maxAmount) =>
          accounts
            .mpp({ maxAmount, session: fixed })
            .fetch('http://mpp.test/proof')
            .then(
              () => undefined,
              (error: Error) => [error.name, error.message],
            ),
      ),
    )

    expect({ credentials: endpoint.credentials, errors })
      .toMatchInlineSnapshot(`
        {
          "credentials": [],
          "errors": [
            [
              "mpp.MaxAmountInvalidError",
              "Invalid \`maxAmount\`: "" is not a decimal amount of 0 or more. Pass a decimal string, such as \`'0.1'\`.",
            ],
            [
              "mpp.MaxAmountInvalidError",
              "Invalid \`maxAmount\`: "1e3" is not a decimal amount of 0 or more. Pass a decimal string, such as \`'0.1'\`.",
            ],
            [
              "mpp.MaxAmountInvalidError",
              "Invalid \`maxAmount\`: "-1" is not a decimal amount of 0 or more. Pass a decimal string, such as \`'0.1'\`.",
            ],
            [
              "mpp.MaxAmountPrecisionError",
              "Invalid \`maxAmount\`: 0.0000001 has more than 6 decimals. Round it to 6 decimals.",
            ],
            [
              "mpp.MaxAmountInvalidError",
              "Invalid \`maxAmount\`: "0.1" is not a decimal amount of 0 or more. Pass a decimal string, such as \`'0.1'\`.",
            ],
          ],
        }
      `)
  })

  test('refuses an untyped NaN, null, number, or symbol maxAmount after a payment of the same access key', async () => {
    const endpoint = server()
    const accounts = instance({ fetch: endpoint.fetch })
    const fixed = session({ expiry: 3600 })
    await accounts.mpp({ session: fixed }).fetch('http://mpp.test/proof')
    await accounts
      .mpp({ maxAmount: '0.1', session: fixed })
      .fetch('http://mpp.test/proof')

    const errors = await Promise.all(
      [Number.NaN, null, 0.1, Symbol()].map((maxAmount) =>
        accounts
          .mpp({ maxAmount: maxAmount as unknown as string, session: fixed })
          .fetch('http://mpp.test/proof')
          .then(
            () => undefined,
            (error: Error) => error.name,
          ),
      ),
    )

    expect({ credentials: endpoint.credentials.length, errors })
      .toMatchInlineSnapshot(`
        {
          "credentials": 8,
          "errors": [
            "mpp.MaxAmountInvalidError",
            "mpp.MaxAmountInvalidError",
            "mpp.MaxAmountInvalidError",
            "mpp.MaxAmountInvalidError",
          ],
        }
      `)
  })

  test('sends each request of a session manager when a read of the store fails', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const store = Store.file(path)
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    const accounts = instance({ store })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    // A damaged file fails each read of the store, as a hand edit does.
    await Fs.writeFile(path, 'not json')

    // Nothing listens at the URL, so a request that the manager sends rejects with a network error.
    const error = await manager
      .fetch('http://127.0.0.1:9/content')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
  })

  test('sends the identity to an origin of `identity.scope` that the app names with a trailing slash', async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: { ...session({ expiry: 3600 }), idToken: 'id-token' } },
      version: 0,
    })
    // A free API records the headers of each request that it receives.
    const headers: Http.IncomingHttpHeaders[] = []
    const api = Http.createServer((request, response) => {
      headers.push(request.headers)
      response.end('free')
    })
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
    const address = api.address()
    if (!address || typeof address === 'string') throw new Error('No port.')
    const origin = `http://127.0.0.1:${address.port}`
    const accounts = instance({
      // An origin read from the environment often ends with a slash, such as `API_URL`.
      identity: { scope: [`${origin}/`] },
      store,
    })

    await accounts.mpp().fetch(`${origin}/fortune`)
    await new Promise((resolve) => api.close(resolve))

    expect(
      headers.map((entry) => [entry.authorization, entry['tempo-id-token']]),
    ).toMatchInlineSnapshot(`
      [
        [
          "Bearer access-token",
          "id-token",
        ],
      ]
    `)
  })

  test('refuses an entry of `identity.scope` with a path, without its secrets in the error, before any request', () => {
    expect(() =>
      mpp({
        identity: {
          scope: ['https://user:secret@api.example.com/v1?key=secret'],
        },
      }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: Invalid identity scope: an entry of \`https://api.example.com\` names a path, a query, or a fragment. Name the origin alone.]`,
    )
  })

  test('refuses a malformed entry of `identity.scope` without the entry in the error', () => {
    const error = (() => {
      try {
        mpp({
          identity: {
            scope: ['https://user:secret@api.example.com:invalid/?key=secret'],
          },
        })
      } catch (error) {
        return error as Error
      }
    })()

    expect({
      cause: error?.cause,
      error,
      secret: JSON.stringify({ ...error }).includes('secret'),
    }).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "error": [TypeError: Invalid identity scope: an entry is no URL. Name each origin, such as \`https://api.example.com\`.],
        "secret": false,
      }
    `)
  })

  test("sends the access token and the ID token of the instance's session to the origins of `identity.scope`, and none to another origin", async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: { ...session({ expiry: 3600 }), idToken: 'id-token' } },
      version: 0,
    })
    const requests: Request[] = []
    const accounts = instance({
      fetch: (input, init) => {
        requests.push(new Request(input, init))
        return Promise.resolve(new Response('free'))
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    await accounts.mpp().fetch('https://api.example.com/fortune')
    await accounts.mpp().fetch('https://other.example.com/fortune')

    expect(
      requests.map((request) => [
        request.url,
        request.headers.get('authorization'),
        request.headers.get('tempo-id-token'),
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "https://api.example.com/fortune",
          "Bearer access-token",
          "id-token",
        ],
        [
          "https://other.example.com/fortune",
          null,
          null,
        ],
      ]
    `)
  })

  test("sends the access token and the ID token of the instance's session from a session manager to the origins of `identity.scope`", async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: { ...session({ expiry: 3600 }), idToken: 'id-token' } },
      version: 0,
    })
    const requests: Request[] = []
    const accounts = instance({
      fetch: (input, init) => {
        requests.push(new Request(input, init))
        return Promise.resolve(new Response('free'))
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    await accounts.mpp.session().fetch('https://api.example.com/content')

    expect(
      requests.map((request) => [
        request.url,
        request.headers.get('authorization'),
        request.headers.get('tempo-id-token'),
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "https://api.example.com/content",
          "Bearer access-token",
          "id-token",
        ],
      ]
    `)
  })

  test('sends a Bearer access token that no DPoP key binds as Bearer, without a proof, from an instance with a `dpop` key', async () => {
    const store = Store.memory()
    // A session that the app saved before it set its `dpop` key holds a Bearer token until a refresh.
    await store.setItem(name, {
      state: { session: session({ expiry: 3600 }) },
      version: 0,
    })
    // A free API records the headers of each request that it receives.
    const headers: Http.IncomingHttpHeaders[] = []
    const api = Http.createServer((request, response) => {
      headers.push(request.headers)
      response.end('free')
    })
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
    const address = api.address()
    if (!address || typeof address === 'string') throw new Error('No port.')
    const origin = `http://127.0.0.1:${address.port}`
    const accounts = instance({
      dpop: await Dpop.create(),
      identity: { scope: [origin] },
      store,
    })

    await accounts.mpp().fetch(`${origin}/fortune`)
    await new Promise((resolve) => api.close(resolve))

    // An API that verifies Tempo ID tokens refuses a Bearer token sent with the `DPoP` scheme.
    expect(
      headers.map((entry) => [entry.authorization, entry.dpop !== undefined]),
    ).toMatchInlineSnapshot(`
      [
        [
          "Bearer access-token",
          false,
        ],
      ]
    `)
  })

  test('sends a request to an origin of `identity.scope` once more with the nonce of a `use_dpop_nonce` refusal of a DPoP token, and sends the nonce of each later `DPoP-Nonce` header in the next proof', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const accounts = instance({
      dpop,
      fetch: api.fetch,
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const first = await accounts.mpp().fetch('https://api.example.com/notes', {
      body: 'note',
      method: 'POST',
    })
    const second = await accounts.mpp().fetch('https://api.example.com/notes')

    expect({
      requests: api.requests,
      statuses: [first.status, second.status],
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          {
            "body": "note",
            "nonce": undefined,
            "verified": true,
          },
          {
            "body": "note",
            "nonce": "nonce-1",
            "verified": true,
          },
          {
            "body": "",
            "nonce": "nonce-2",
            "verified": true,
          },
        ],
        "statuses": [
          200,
          200,
        ],
      }
    `)
  })

  test('sends a request of a session manager once more to an origin of `identity.scope` that refuses its DPoP nonce, and a streamed body once, also while a stream of the manager reads', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const events = new TransformStream<Uint8Array, Uint8Array>()
    const accounts = instance({
      dpop,
      // The API names no nonce of the next proof on a success, so it refuses each request once.
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (new URL(request.url).pathname === '/events')
          return new Response(events.readable, {
            headers: { 'content-type': 'text/event-stream' },
          })
        const response = await api.fetch(request)
        if (response.ok) response.headers.delete('dpop-nonce')
        return response
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })
    const manager = accounts.mpp.session()
    const send = async (body: BodyInit) => {
      // Node needs `duplex` for a stream, which the DOM's type does not name.
      const init = { body, duplex: 'half', method: 'POST' }
      const url = 'https://api.example.com/notes'
      return (await manager.fetch(url, init)).status
    }

    const text = await send('text')
    const streamed = await send(new Blob(['streamed']).stream())
    const stream = await manager.sse('https://api.example.com/events')
    const read = stream[Symbol.asyncIterator]().next()
    // Each direct request changes the nonce of the API, so it refuses the next one of the manager.
    await api.fetch('https://api.example.com/notes')
    const overlapping = await send(new Blob(['overlapping']).stream())
    await events.writable.close()
    await read
    await api.fetch('https://api.example.com/notes')
    const last = await send('last')

    expect({
      requests: api.requests.map((request) => request.body),
      statuses: { last, overlapping, streamed, text },
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "text",
          "text",
          "streamed",
          "",
          "overlapping",
          "",
          "last",
          "last",
        ],
        "statuses": {
          "last": 200,
          "overlapping": 401,
          "streamed": 401,
          "text": 200,
        },
      }
    `)
  })

  test('reads the body once for both the session manager resend check and the request', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const accounts = instance({
      dpop,
      fetch: api.fetch,
      identity: { scope: ['https://api.example.com'] },
      store,
    })
    const manager = accounts.mpp.session()
    let reads = 0
    const init = {
      get body() {
        return ++reads === 1 ? 'text' : new Blob(['stream']).stream()
      },
      duplex: 'half',
      method: 'POST',
    }

    await manager.fetch('https://api.example.com/notes', init)

    expect(reads).toMatchInlineSnapshot(`1`)
    expect(api.requests.map((request) => request.body)).toMatchInlineSnapshot(`
      [
        "text",
        "text",
      ]
    `)
  })

  test('signs once per request after the API supplies a DPoP nonce', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    let reads = 0
    const accounts = instance({
      dpop: {
        ...dpop,
        get privateKey() {
          reads++
          return dpop.privateKey
        },
      },
      fetch: api.fetch,
      identity: { scope: ['https://api.example.com'] },
      store,
    })
    const payer = accounts.mpp()
    await payer.fetch('https://api.example.com/notes')

    const before = reads
    const response = await payer.fetch('https://api.example.com/notes')

    expect({
      privateKeyReads: reads - before,
      requests: api.requests.length,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "privateKeyReads": 1,
        "requests": 3,
        "status": 200,
      }
    `)
  })

  test('refreshes the access token and sends the current nonce from `fetch` and from a session manager to an origin of `identity.scope` that refuses the DPoP nonce and the access token in either order, as `session.fetch` does', async () => {
    const dpop = await Dpop.create()
    // Runs a request against Tempo ID's token endpoint and an API that refuses the first access
    // token and each proof without the nonce `nonce-1`, with the check of the nonce first or not.
    async function run(options: { manager: boolean; nonceFirst: boolean }) {
      const requests: string[] = []
      let origin = ''
      // The token of each version binds the instance's DPoP key, and names Tempo ID's origin.
      const token = (version: number) =>
        [
          { alg: 'RS256', typ: 'at+jwt' },
          {
            aud: [origin],
            cnf: { jkt: Dpop.thumbprint(dpop) },
            exp: Math.floor(Date.now() / 1000) + 3600,
            iss: origin,
            sub: 'user_1',
            version,
          },
        ]
          .map((part) =>
            Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
          )
          .concat('signature')
          .join('.')
      const server = Http.createServer((request, response) => {
        const { pathname } = new URL(request.url ?? '/', 'http://localhost')
        if (pathname === '/oauth2/token') {
          requests.push('POST /oauth2/token')
          response.setHeader('content-type', 'application/json')
          return response.end(
            JSON.stringify({
              access_token: token(2),
              expires_in: 3600,
              refresh_token: 'refresh-token-2',
              token_type: 'DPoP',
            }),
          )
        }
        const read = (value: string | undefined) =>
          JSON.parse(Base64.toString(value?.split('.')[1] ?? '')) as {
            nonce?: string | undefined
            version?: number | undefined
          }
        const { nonce } = read(request.headers.dpop as string | undefined)
        const { version } = read(request.headers.authorization?.split(' ')[1])
        requests.push(
          `${request.method} ${pathname} token ${version} nonce ${nonce}`,
        )
        const refuse = (error: string) => {
          response.writeHead(401, {
            'dpop-nonce': 'nonce-1',
            'www-authenticate': `DPoP error="${error}"`,
          })
          response.end()
          return true
        }
        const checks = [
          () => nonce !== 'nonce-1' && refuse('use_dpop_nonce'),
          () => version === 1 && refuse('invalid_token'),
        ]
        if (!options.nonceFirst) checks.reverse()
        if (checks.some((check) => check())) return
        response.end('notes')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
      onTestFinished(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
      )
      const store = Store.memory()
      await store.setItem(
        `tempo-id:session:["${origin}","https://app.example.com",1337]`,
        {
          state: {
            session: {
              ...session({ chainId: 1337, expiry: 3600 }),
              accessToken: token(1),
              refreshToken: 'refresh-token-1',
            },
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        dpop,
        plugins: [
          viem({ transport: http('http://127.0.0.1:9') }),
          mpp({ identity: { scope: [origin] } }),
        ],
        store,
        url: origin,
      })
      const payer = options.manager ? accounts.mpp.session() : accounts.mpp()
      const response = await payer.fetch(`${origin}/notes`)
      return { requests, status: response.status }
    }

    const [nonceFirst, tokenFirst, manager_nonceFirst, manager_tokenFirst] =
      await Promise.all([
        run({ manager: false, nonceFirst: true }),
        run({ manager: false, nonceFirst: false }),
        run({ manager: true, nonceFirst: true }),
        run({ manager: true, nonceFirst: false }),
      ])

    expect({
      manager_nonceFirst,
      manager_tokenFirst,
      nonceFirst,
      tokenFirst,
    }).toMatchInlineSnapshot(`
      {
        "manager_nonceFirst": {
          "requests": [
            "GET /notes token 1 nonce undefined",
            "GET /notes token 1 nonce nonce-1",
            "POST /oauth2/token",
            "GET /notes token 2 nonce nonce-1",
          ],
          "status": 200,
        },
        "manager_tokenFirst": {
          "requests": [
            "GET /notes token 1 nonce undefined",
            "POST /oauth2/token",
            "GET /notes token 2 nonce undefined",
            "GET /notes token 2 nonce nonce-1",
          ],
          "status": 200,
        },
        "nonceFirst": {
          "requests": [
            "GET /notes token 1 nonce undefined",
            "GET /notes token 1 nonce nonce-1",
            "POST /oauth2/token",
            "GET /notes token 2 nonce nonce-1",
          ],
          "status": 200,
        },
        "tokenFirst": {
          "requests": [
            "GET /notes token 1 nonce undefined",
            "POST /oauth2/token",
            "GET /notes token 2 nonce undefined",
            "GET /notes token 2 nonce nonce-1",
          ],
          "status": 200,
        },
      }
    `)
  })

  test('adopts the tokens of another process on `Store.file` from `fetch` to an origin of `identity.scope` that refuses the access token, as `session.fetch` does', async () => {
    // Runs a request whose refusal arrives after another instance on the same file refreshed the
    // tokens, as a CLI does beside a server on the user's file.
    async function run(caller: 'mpp' | 'session') {
      const requests: string[] = []
      let origin = ''
      let version = 1
      let other: (() => Promise<unknown>) | undefined
      const token = (version: number) =>
        [
          { alg: 'RS256', typ: 'at+jwt' },
          {
            aud: [origin],
            exp: Math.floor(Date.now() / 1000) + 3600,
            iss: origin,
            sub: 'user_1',
            version,
          },
        ]
          .map((part) =>
            Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
          )
          .concat('signature')
          .join('.')
      const server = Http.createServer((request, response) => {
        const { pathname } = new URL(request.url ?? '/', 'http://localhost')
        if (pathname === '/oauth2/token') {
          version++
          requests.push(`POST /oauth2/token -> token ${version}`)
          response.setHeader('content-type', 'application/json')
          return response.end(
            JSON.stringify({
              access_token: token(version),
              expires_in: 3600,
              refresh_token: `refresh-token-${version}`,
              token_type: 'Bearer',
            }),
          )
        }
        const sent = JSON.parse(
          Base64.toString(
            request.headers.authorization?.split(' ')[1]?.split('.')[1] ?? '',
          ),
        ) as { version: number }
        requests.push(`${request.method} ${pathname} token ${sent.version}`)
        if (sent.version !== 1) return response.end('notes')
        // The other process refreshes before the API answers the refusal.
        const refreshing = other ?? (() => Promise.resolve())
        other = undefined
        // The callback of the server returns nothing, so the answer follows the refresh.
        void refreshing().then(() => {
          response.writeHead(401, {
            'www-authenticate': 'Bearer error="invalid_token"',
          })
          response.end()
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
      onTestFinished(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
      )
      const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
      onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
      const path = Path.join(directory, 'store.json')
      await Store.file(path).setItem(
        `tempo-id:session:["${origin}","https://app.example.com",1337]`,
        {
          state: {
            session: {
              ...session({ chainId: 1337, expiry: 3600 }),
              accessToken: token(1),
              refreshToken: 'refresh-token-1',
            },
          },
          version: 0,
        },
      )
      const create = () =>
        Accounts.create({
          chain: 1337,
          clientId: 'https://app.example.com',
          plugins: [
            viem({ transport: http('http://127.0.0.1:9') }),
            mpp({ identity: { scope: [origin] } }),
          ],
          store: Store.file(path),
          url: origin,
        })
      const accounts = create()
      const otherAccounts = create()
      other = () => otherAccounts.session.refresh()
      await Promise.all([accounts.session.get(), otherAccounts.session.get()])

      const url = `${origin}/notes`
      const response =
        caller === 'mpp'
          ? await accounts.mpp().fetch(url)
          : await accounts.session.fetch({ url })

      return { requests, status: response.status }
    }

    const [mppFetch, sessionFetch] = await Promise.all([
      run('mpp'),
      run('session'),
    ])

    expect({ mppFetch, sessionFetch }).toMatchInlineSnapshot(`
      {
        "mppFetch": {
          "requests": [
            "GET /notes token 1",
            "POST /oauth2/token -> token 2",
            "GET /notes token 2",
          ],
          "status": 200,
        },
        "sessionFetch": {
          "requests": [
            "GET /notes token 1",
            "POST /oauth2/token -> token 2",
            "GET /notes token 2",
          ],
          "status": 200,
        },
      }
    `)
  })

  test('refreshes once more from `fetch` to an origin of `identity.scope` that refuses the tokens of another process on `Store.file` too, and sends the request again or ends the session at the refusal of its refresh token, as `session.fetch` does', async () => {
    // Runs a request whose refusal arrives after another instance on the same file refreshed the
    // tokens. The API refuses the tokens of both versions. With `ended`, Tempo ID then ends the
    // grant, so it refuses each refresh token too.
    async function run(caller: 'mpp' | 'session', ended: boolean) {
      const requests: string[] = []
      let origin = ''
      let revoked = false
      let version = 1
      let other: (() => Promise<unknown>) | undefined
      const token = (version: number) =>
        [
          { alg: 'RS256', typ: 'at+jwt' },
          {
            aud: [origin],
            exp: Math.floor(Date.now() / 1000) + 3600,
            iss: origin,
            sub: 'user_1',
            version,
          },
        ]
          .map((part) =>
            Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
          )
          .concat('signature')
          .join('.')
      const server = Http.createServer((request, response) => {
        const { pathname } = new URL(request.url ?? '/', 'http://localhost')
        if (pathname === '/oauth2/token') {
          response.setHeader('content-type', 'application/json')
          if (revoked) {
            requests.push('POST /oauth2/token -> invalid_grant')
            response.statusCode = 400
            return response.end(JSON.stringify({ error: 'invalid_grant' }))
          }
          version++
          requests.push(`POST /oauth2/token -> token ${version}`)
          return response.end(
            JSON.stringify({
              access_token: token(version),
              expires_in: 3600,
              refresh_token: `refresh-token-${version}`,
              token_type: 'Bearer',
            }),
          )
        }
        if (!request.headers.authorization) {
          requests.push(`${request.method} ${pathname}`)
          return response.end()
        }
        const sent = JSON.parse(
          Base64.toString(
            request.headers.authorization.split(' ')[1]?.split('.')[1] ?? '',
          ),
        ) as { version: number }
        requests.push(`${request.method} ${pathname} token ${sent.version}`)
        if (sent.version === 3) return response.end('notes')
        // The other process refreshes before the API answers the refusal, and Tempo ID can end
        // the grant after it.
        const refreshing = other ?? (() => Promise.resolve())
        other = undefined
        // The callback of the server returns nothing, so the answer follows the refresh.
        void refreshing().then(() => {
          revoked = ended
          response.writeHead(401, {
            'www-authenticate': 'Bearer error="invalid_token"',
          })
          response.end()
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
      onTestFinished(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
      )
      const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
      onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
      const path = Path.join(directory, 'store.json')
      await Store.file(path).setItem(
        `tempo-id:session:["${origin}","https://app.example.com",1337]`,
        {
          state: {
            session: {
              ...session({ chainId: 1337, expiry: 3600 }),
              accessToken: token(1),
              refreshToken: 'refresh-token-1',
            },
          },
          version: 0,
        },
      )
      const create = () =>
        Accounts.create({
          chain: 1337,
          clientId: 'https://app.example.com',
          plugins: [
            viem({ transport: http('http://127.0.0.1:9') }),
            mpp({ identity: { scope: [origin] } }),
          ],
          store: Store.file(path),
          url: origin,
        })
      const accounts = create()
      const otherAccounts = create()
      other = () => otherAccounts.session.refresh()
      await Promise.all([accounts.session.get(), otherAccounts.session.get()])

      const url = `${origin}/notes`
      const response =
        caller === 'mpp'
          ? await accounts.mpp().fetch(url)
          : await accounts.session.fetch({ url })

      return {
        requests,
        session: accounts.session.status.get().status,
        status: response.status,
      }
    }

    const [mppFetch, sessionFetch, mppEnded, sessionEnded] = await Promise.all([
      run('mpp', false),
      run('session', false),
      run('mpp', true),
      run('session', true),
    ])

    expect({ mppEnded, mppFetch, sessionEnded, sessionFetch })
      .toMatchInlineSnapshot(`
        {
          "mppEnded": {
            "requests": [
              "GET /notes token 1",
              "POST /oauth2/token -> token 2",
              "GET /notes token 2",
              "POST /oauth2/token -> invalid_grant",
            ],
            "session": "signedOut",
            "status": 401,
          },
          "mppFetch": {
            "requests": [
              "GET /notes token 1",
              "POST /oauth2/token -> token 2",
              "GET /notes token 2",
              "POST /oauth2/token -> token 3",
              "GET /notes token 3",
            ],
            "session": "signedIn",
            "status": 200,
          },
          "sessionEnded": {
            "requests": [
              "GET /notes token 1",
              "POST /oauth2/token -> token 2",
              "GET /notes token 2",
              "POST /oauth2/token -> invalid_grant",
            ],
            "session": "signedOut",
            "status": 401,
          },
          "sessionFetch": {
            "requests": [
              "GET /notes token 1",
              "POST /oauth2/token -> token 2",
              "GET /notes token 2",
              "POST /oauth2/token -> token 3",
              "GET /notes token 3",
            ],
            "session": "signedIn",
            "status": 200,
          },
        }
      `)
  })

  test('refreshes with a request from `fetch` to an origin of `identity.scope` that refuses the access token of the resend at a `use_dpop_nonce` refusal, when another process saved its tokens before the resend read its access token', async () => {
    const dpop = await Dpop.create()
    const memory = Store.memory()
    // Each version of the tokens holds the same access key.
    const held = session({ chainId: 1337, expiry: 3600 })
    const requests: string[] = []
    let key = ''
    let origin = ''
    let version = 2
    // The token of each version binds the instance's DPoP key, and names Tempo ID's origin.
    const token = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        {
          aud: [origin],
          cnf: { jkt: Dpop.thumbprint(dpop) },
          exp: Math.floor(Date.now() / 1000) + 3600,
          iss: origin,
          sub: 'user_1',
          version,
        },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const server = Http.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost')
      if (pathname === '/oauth2/token') {
        version++
        requests.push(`POST /oauth2/token -> token ${version}`)
        response.setHeader('content-type', 'application/json')
        return response.end(
          JSON.stringify({
            access_token: token(version),
            expires_in: 3600,
            refresh_token: `refresh-token-${version}`,
            token_type: 'DPoP',
          }),
        )
      }
      // The revocation of the refresh token that the adoption replaced runs beside the call.
      if (pathname === '/oauth2/revoke') return response.end()
      const read = (value: string | undefined) =>
        JSON.parse(Base64.toString(value?.split('.')[1] ?? '')) as {
          nonce?: string | undefined
          version?: number | undefined
        }
      const { nonce } = read(request.headers.dpop as string | undefined)
      const { version: sent } = read(
        request.headers.authorization?.split(' ')[1],
      )
      requests.push(
        `${request.method} ${pathname} token ${sent} nonce ${nonce}`,
      )
      const refuse = (error: string) => {
        response.writeHead(401, {
          'dpop-nonce': 'nonce-1',
          'www-authenticate': `DPoP error="${error}"`,
        })
        response.end()
      }
      if (sent === 1 && nonce === 'nonce-1') return refuse('invalid_token')
      if (nonce === 'nonce-1') return response.end('notes')
      // Another process saves the tokens of version 2 after the request read its access token,
      // and before the API answers the refusal of the proof.
      void (async () => {
        const arrived = Date.now()
        await expect.poll(() => Date.now()).toBeGreaterThan(arrived)
        await memory.setItem(key, {
          state: {
            session: {
              ...held,
              accessToken: token(2),
              expiresAt: Date.now() + 3_600_000,
              receivedAt: Date.now(),
              refreshToken: 'refresh-token-2',
            },
          },
          version: 0,
        })
        refuse('use_dpop_nonce')
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    key = `tempo-id:session:["${origin}","https://app.example.com",1337]`
    await memory.setItem(key, {
      state: {
        session: {
          ...held,
          accessToken: token(1),
          refreshToken: 'refresh-token-1',
        },
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      dpop,
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({ identity: { scope: [origin] } }),
      ],
      // The store holds no lock and sends no change, as a store of another process.
      store: Store.from({
        getItem: (item) => memory.getItem(item),
        removeItem: (item) => memory.removeItem(item),
        setItem: (item, value) => memory.setItem(item, value),
      }),
      url: origin,
    })
    await accounts.session.get()

    const response = await accounts.mpp().fetch(`${origin}/notes`)

    expect({ requests, status: response.status }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes token 1 nonce undefined",
          "GET /notes token 1 nonce nonce-1",
          "POST /oauth2/token -> token 3",
          "GET /notes token 3 nonce nonce-1",
        ],
        "status": 200,
      }
    `)
  })

  test('sends the tokens of a refresh beside the call from `fetch` to an origin of `identity.scope` that refuses the tokens of another process too, with the current ID token, and rotates the refresh token no more', async () => {
    const memory = Store.memory()
    // Each version of the tokens holds the same access key.
    const held = session({ chainId: 1337, expiry: 3600 })
    const requests: string[] = []
    let key = ''
    let origin = ''
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let version = 2
    const jwt = (typ: string, version: number) =>
      [
        { alg: 'RS256', typ },
        {
          aud: [origin],
          exp: Math.floor(Date.now() / 1000) + 3600,
          iss: origin,
          sub: 'user_1',
          version,
        },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const server = Http.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost')
      if (pathname === '/oauth2/token') {
        version++
        requests.push(`POST /oauth2/token -> token ${version}`)
        response.setHeader('content-type', 'application/json')
        return response.end(
          JSON.stringify({
            access_token: jwt('at+jwt', version),
            expires_in: 3600,
            id_token: jwt('JWT', version),
            refresh_token: `refresh-token-${version}`,
            token_type: 'Bearer',
          }),
        )
      }
      // The revocation of the refresh token that the adoption replaced runs beside the call.
      if (pathname === '/oauth2/revoke') return response.end()
      const read = (value: string | string[] | undefined) =>
        typeof value === 'string'
          ? (
              JSON.parse(Base64.toString(value.split('.')[1] ?? '')) as {
                version?: number | undefined
              }
            ).version
          : undefined
      const sent = read(request.headers.authorization?.split(' ')[1])
      const id = read(request.headers['tempo-id-token'])
      requests.push(`${request.method} ${pathname} token ${sent} id ${id}`)
      const refuse = () => {
        response.writeHead(401, {
          'www-authenticate': 'Bearer error="invalid_token"',
        })
        response.end()
      }
      if (sent === 3) return response.end('notes')
      if (pathname === '/other') return refuse()
      // The API answers the resend with the tokens of version 2 after another call refreshed them.
      if (sent === 2) return void released.then(refuse)
      // Another process saves the tokens of version 2 after the request read its access token,
      // and before the API answers the refusal.
      void (async () => {
        const arrived = Date.now()
        await expect.poll(() => Date.now()).toBeGreaterThan(arrived)
        await memory.setItem(key, {
          state: {
            session: {
              ...held,
              accessToken: jwt('at+jwt', 2),
              expiresAt: Date.now() + 3_600_000,
              idToken: jwt('JWT', 2),
              receivedAt: Date.now(),
              refreshToken: 'refresh-token-2',
            },
          },
          version: 0,
        })
        refuse()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    key = `tempo-id:session:["${origin}","https://app.example.com",1337]`
    await memory.setItem(key, {
      state: {
        session: {
          ...held,
          accessToken: jwt('at+jwt', 1),
          idToken: jwt('JWT', 1),
          refreshToken: 'refresh-token-1',
        },
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({ identity: { scope: [origin] } }),
      ],
      // The store holds no lock and sends no change, as a store of another process.
      store: Store.from({
        getItem: (item) => memory.getItem(item),
        removeItem: (item) => memory.removeItem(item),
        setItem: (item, value) => memory.setItem(item, value),
      }),
      url: origin,
    })
    await accounts.session.get()

    const pending = accounts.mpp().fetch(`${origin}/notes`)
    await expect.poll(() => requests.at(-1)).toMatch(/^GET \/notes token 2/)
    // Another call refreshes the tokens of version 2 while the API holds the resend.
    const other = await accounts.session.fetch({ url: `${origin}/other` })
    release()
    const response = await pending

    expect({ other: other.status, requests, status: response.status })
      .toMatchInlineSnapshot(`
        {
          "other": 200,
          "requests": [
            "GET /notes token 1 id 1",
            "GET /notes token 2 id 2",
            "GET /other token 2 id undefined",
            "POST /oauth2/token -> token 3",
            "GET /other token 3 id undefined",
            "GET /notes token 3 id 3",
          ],
          "status": 200,
        }
      `)
  })

  test('refreshes once more from `fetch` to an origin of `identity.scope` that refuses the tokens of another process in the resend at a `use_dpop_nonce` refusal of the resend of mppx', async () => {
    const dpop = await Dpop.create()
    const memory = Store.memory()
    // Each version of the tokens holds the same access key.
    const held = session({ chainId: 1337, expiry: 3600 })
    const requests: string[] = []
    let key = ''
    let origin = ''
    let version = 2
    // The token of each version binds the instance's DPoP key, and names Tempo ID's origin.
    const token = (version: number) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        {
          aud: [origin],
          cnf: { jkt: Dpop.thumbprint(dpop) },
          exp: Math.floor(Date.now() / 1000) + 3600,
          iss: origin,
          sub: 'user_1',
          version,
        },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    const server = Http.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost')
      if (pathname === '/oauth2/token') {
        version++
        requests.push(`POST /oauth2/token -> token ${version}`)
        response.setHeader('content-type', 'application/json')
        return response.end(
          JSON.stringify({
            access_token: token(version),
            expires_in: 3600,
            refresh_token: `refresh-token-${version}`,
            token_type: 'DPoP',
          }),
        )
      }
      // The revocation of the refresh token that the adoption replaced runs beside the call.
      if (pathname === '/oauth2/revoke') return response.end()
      const read = (value: string | undefined) =>
        JSON.parse(Base64.toString(value?.split('.')[1] ?? '')) as {
          nonce?: string | undefined
          version?: number | undefined
        }
      const { nonce } = read(request.headers.dpop as string | undefined)
      const { version: sent } = read(
        request.headers.authorization?.split(' ')[1],
      )
      requests.push(
        `${request.method} ${pathname} token ${sent} nonce ${nonce}`,
      )
      const refuse = (error: string) => {
        response.writeHead(401, {
          'dpop-nonce': 'nonce-1',
          'www-authenticate': `DPoP error="${error}"`,
        })
        response.end()
      }
      if (sent === 3) return response.end('notes')
      if (sent === 2 && nonce !== 'nonce-1') return refuse('use_dpop_nonce')
      if (sent === 2) return refuse('invalid_token')
      // Another process saves the tokens of version 2 after the request read its access token,
      // and before the API answers the refusal.
      void (async () => {
        const arrived = Date.now()
        await expect.poll(() => Date.now()).toBeGreaterThan(arrived)
        await memory.setItem(key, {
          state: {
            session: {
              ...held,
              accessToken: token(2),
              expiresAt: Date.now() + 3_600_000,
              receivedAt: Date.now(),
              refreshToken: 'refresh-token-2',
            },
          },
          version: 0,
        })
        response.writeHead(401, {
          'www-authenticate': 'DPoP error="invalid_token"',
        })
        response.end()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    key = `tempo-id:session:["${origin}","https://app.example.com",1337]`
    await memory.setItem(key, {
      state: {
        session: {
          ...held,
          accessToken: token(1),
          refreshToken: 'refresh-token-1',
        },
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      dpop,
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({ identity: { scope: [origin] } }),
      ],
      // The store holds no lock and sends no change, as a store of another process.
      store: Store.from({
        getItem: (item) => memory.getItem(item),
        removeItem: (item) => memory.removeItem(item),
        setItem: (item, value) => memory.setItem(item, value),
      }),
      url: origin,
    })
    await accounts.session.get()

    const response = await accounts.mpp().fetch(`${origin}/notes`)

    expect({ requests, status: response.status }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes token 1 nonce undefined",
          "GET /notes token 2 nonce undefined",
          "GET /notes token 2 nonce nonce-1",
          "POST /oauth2/token -> token 3",
          "GET /notes token 3 nonce nonce-1",
        ],
        "status": 200,
      }
    `)
  })

  test('settles `fetch` to an origin of `identity.scope` that refuses the access token, and a later sign-out, when the access key of the tokens that another process saved expires while the refresh reads the store', async () => {
    const memory = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const requests: string[] = []
    let origin = ''
    let key = ''
    // The read of the rotations waits until the access key of the stored tokens expires, after
    // the refresh adopted them.
    let expiring: Session.Session | undefined
    const store = Store.from({
      async getItem(item) {
        if (expiring && item === `${key}:rotated`) {
          const stored = expiring
          expiring = undefined
          await expect
            .poll(() => Session.expired(stored), { timeout: 5_000 })
            .toBeTruthy()
        }
        return memory.getItem(item)
      },
      removeItem: (item) => memory.removeItem(item),
      setItem: (item, value) => memory.setItem(item, value),
    })
    const server = Http.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost')
      const authorization = request.headers.authorization?.split(' ')[1]
      requests.push(
        `${request.method} ${pathname}${authorization ? ` ${authorization}` : ''}`,
      )
      if (pathname.startsWith('/oauth2/') || authorization !== 'access-token')
        return response.end()
      // Another process saves tokens of the same account before the API answers the refusal.
      // Their access key expires within two seconds.
      void (async () => {
        const arrived = Date.now()
        await expect.poll(() => Date.now()).toBeGreaterThan(arrived)
        const stored = {
          ...session({ chainId: 1337, expiry: 2, owner }),
          accessToken: 'access-token-2',
          receivedAt: Date.now(),
          refreshToken: 'refresh-token-2',
        }
        await memory.setItem(key, { state: { session: stored }, version: 0 })
        expiring = stored
        response.writeHead(401, {
          'www-authenticate': 'Bearer error="invalid_token"',
        })
        response.end()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    key = `tempo-id:session:["${origin}","https://app.example.com",1337]`
    await memory.setItem(key, {
      state: {
        session: {
          ...session({ chainId: 1337, expiry: 3600, owner }),
          refreshToken: 'refresh-token',
        },
      },
      version: 0,
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({ identity: { scope: [origin] } }),
      ],
      store,
      url: origin,
    })
    await accounts.session.get()

    const response = await accounts.mpp().fetch(`${origin}/notes`)
    await accounts.signOut()

    expect({
      requests,
      session: accounts.session.status.get().status,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "GET /notes access-token",
          "POST /oauth2/revoke",
        ],
        "session": "signedOut",
        "status": 401,
      }
    `)
  })

  test('rejects `fetch` with the reason of an abort while the access token for an origin of `identity.scope` waits for its refresh', async () => {
    const controller = new AbortController()
    const requests: string[] = []
    // Tempo ID answers no refresh until the test ends, and the request aborts once the refresh
    // reaches it.
    const stalled: Http.ServerResponse[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      controller.abort(new Error('The request timed out.'))
      stalled.push(response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          for (const response of stalled) response.destroy()
          server.close(() => resolve())
        }),
    )
    const store = Store.memory()
    // The access token expires within 5 seconds, so its read waits for the refresh.
    await store.setItem(
      `tempo-id:session:["${origin}","https://app.example.com",1337]`,
      {
        state: {
          session: {
            ...session({ chainId: 1337, expiry: 3600 }),
            expiresAt: Date.now() + 1_000,
            refreshToken: 'refresh-token-1',
          },
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({ identity: { scope: ['https://api.example.com'] } }),
      ],
      store,
      url: origin,
    })
    let result: unknown = 'pending'

    const settled = accounts
      .mpp()
      .fetch('https://api.example.com/notes', { signal: controller.signal })
      .then(
        (response) => (result = response.status),
        (error: Error) => (result = error.message),
      )
    await expect.poll(() => result).not.toBe('pending')
    await settled

    expect({ requests, result }).toMatchInlineSnapshot(`
      {
        "requests": [
          "POST /oauth2/token",
        ],
        "result": "The request timed out.",
      }
    `)
  })

  test('rejects `fetch` with the reason of an abort while the resend of a payment credential waits for the refresh of the access token', async () => {
    const controller = new AbortController()
    const requests: string[] = []
    // Tempo ID answers no refresh until the test ends.
    const stalled: Http.ServerResponse[] = []
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      stalled.push(response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          for (const response of stalled) response.destroy()
          server.close(() => resolve())
        }),
    )
    const { dpop, store: source } = await dpopSession()
    const { state } = (await source.getItem(name)) as {
      state: { session: Session.Session }
    }
    const store = Store.memory()
    // The token refreshes beside the request at once. A read waits for the refresh only within 5
    // seconds of the expiry, so only the read of the resend does.
    const expiresAt = Date.now() + 8_000
    await store.setItem(
      `tempo-id:session:["${origin}","https://app.example.com",1337]`,
      {
        state: {
          session: {
            ...state.session,
            expiresAt,
            refreshToken: 'refresh-token-1',
          },
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      dpop,
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({
          fetch: async () => {
            requests.push('payment')
            await expect
              .poll(() => expiresAt - Date.now(), { timeout: 10_000 })
              .toBeLessThan(5_000)
            // The request aborts once the resend waits for the access token.
            setImmediate(() =>
              controller.abort(new Error('The request timed out.')),
            )
            return new Response(null, {
              headers: {
                'dpop-nonce': 'nonce-1',
                'www-authenticate': 'DPoP error="use_dpop_nonce"',
              },
              status: 401,
            })
          },
          identity: { scope: ['https://api.example.com'] },
        }),
      ],
      store,
      url: origin,
    })

    const result = await accounts
      .mpp()
      .fetch('https://api.example.com/notes', {
        headers: { 'payment-authorization': 'Payment credential' },
        signal: controller.signal,
      })
      .then(
        (response) => response.status,
        (error: Error) => error.message,
      )

    expect({ requests, result }).toMatchInlineSnapshot(`
      {
        "requests": [
          "payment",
          "POST /oauth2/token",
        ],
        "result": "The request timed out.",
      }
    `)
  }, 20_000)

  test('starts no read of the access token for an origin of `identity.scope` once the signal of the request aborted, so a refused refresh leaves no unhandled rejection', async () => {
    const controller = new AbortController()
    const requests: string[] = []
    // Tempo ID refuses each refresh, so each read of the access token rejects.
    const server = Http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response
        .writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: 'invalid_grant' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    const unhandled: unknown[] = []
    const listener = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', listener)
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          process.off('unhandledRejection', listener)
          server.close(() => resolve())
        }),
    )
    const store = Store.memory()
    // The access token expires within 5 seconds, so its read refreshes it.
    await store.setItem(
      `tempo-id:session:["${origin}","https://app.example.com",1337]`,
      {
        state: {
          session: {
            ...session({ chainId: 1337, expiry: 3600 }),
            expiresAt: Date.now() + 1_000,
            refreshToken: 'refresh-token-1',
          },
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({ identity: { scope: ['https://api.example.com'] } }),
      ],
      store,
      url: origin,
    })
    await accounts.session.get()
    controller.abort(new Error('The request timed out.'))

    const error = await accounts
      .mpp()
      .fetch('https://api.example.com/notes', { signal: controller.signal })
      .catch((error: Error) => error.message)
    // A read of the access token joins a refresh in flight, so it settles after the refresh that an
    // aborted request would start. Node reports an unhandled rejection after the microtasks run.
    await accounts.session.accessToken().catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))

    expect({ error, requests, unhandled }).toMatchInlineSnapshot(`
      {
        "error": "The request timed out.",
        "requests": [
          "POST /oauth2/token",
        ],
        "unhandled": [],
      }
    `)
  })

  test('cancels the streamed body of a request to an origin of `identity.scope` with the reason of an abort while the access token waits for its refresh', async () => {
    const controller = new AbortController()
    // Tempo ID answers no refresh until the test ends, and the request aborts once the refresh
    // reaches it.
    const stalled: Http.ServerResponse[] = []
    const server = Http.createServer((_request, response) => {
      controller.abort(new Error('The request timed out.'))
      stalled.push(response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          for (const response of stalled) response.destroy()
          server.close(() => resolve())
        }),
    )
    const store = Store.memory()
    // The access token expires within 5 seconds, so its read waits for the refresh.
    await store.setItem(
      `tempo-id:session:["${origin}","https://app.example.com",1337]`,
      {
        state: {
          session: {
            ...session({ chainId: 1337, expiry: 3600 }),
            expiresAt: Date.now() + 1_000,
            refreshToken: 'refresh-token-1',
          },
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [
        viem({ transport: http('http://127.0.0.1:9') }),
        mpp({ identity: { scope: ['https://api.example.com'] } }),
      ],
      store,
      url: origin,
    })
    const cancels: unknown[] = []
    const body = new ReadableStream<Uint8Array>({
      cancel(reason) {
        cancels.push(reason instanceof Error ? reason.message : reason)
      },
    })

    const error = await accounts
      .mpp()
      .fetch('https://api.example.com/notes', {
        body,
        duplex: 'half',
        method: 'POST',
        signal: controller.signal,
      } as RequestInit)
      .catch((error: Error) => error.message)
    await expect.poll(() => cancels.length).toBe(1)

    expect({ cancels, error, locked: body.locked }).toMatchInlineSnapshot(`
      {
        "cancels": [
          "The request timed out.",
        ],
        "error": "The request timed out.",
        "locked": false,
      }
    `)
  })

  test('throws Accounts.SignedOutError from `fetch` at a `use_dpop_nonce` refusal of an origin of `identity.scope` once the session signed out during the request, and sends no access token again', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const accounts: ReturnType<typeof instance> = instance({
      dpop,
      fetch: async (input, init) => {
        if (api.requests.length === 0) await accounts.signOut()
        return api.fetch(input, init)
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const error = await accounts
      .mpp()
      .fetch('https://api.example.com/notes')
      .catch((error: unknown) => error)

    expect({ error, requests: api.requests.length }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "requests": 1,
      }
    `)
  })

  test('keeps the header edits of the `fetch` transport on the request it sends again at a `use_dpop_nonce` refusal of an origin of `identity.scope`', async () => {
    const { dpop, store } = await dpopSession()
    const stored = (await store.getItem(name)) as {
      state: { session: Record<string, unknown> }
      version: number
    }
    await store.setItem(name, {
      ...stored,
      state: { session: { ...stored.state.session, idToken: 'id-token' } },
    })
    const api = nonceApi()
    const idTokens: (string | null)[] = []
    const accounts = instance({
      dpop,
      // The app's transport sends no ID token, as it edits the request it receives.
      fetch: (input, init) => {
        if (input instanceof Request) input.headers.delete('tempo-id-token')
        idTokens.push(new Request(input, init).headers.get('tempo-id-token'))
        return api.fetch(input, init)
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const response = await accounts.mpp().fetch('https://api.example.com/notes')

    expect({
      idTokens,
      nonces: api.requests.map((request) => request.nonce),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "idTokens": [
          null,
          null,
        ],
        "nonces": [
          undefined,
          "nonce-1",
        ],
        "status": 200,
      }
    `)
  })

  test.each(['paid', 'unpaid'] as const)(
    'sends a POST with an empty body to an origin of `identity.scope` with the `Request` of React Native, whose clone reads the body of an empty one, once more after a DPoP nonce refusal: %s',
    async (kind) => {
      const { headers } = await server({ requiresAuth: true }).fetch(
        'https://mpp.test/notes',
      )
      const challenge = headers.get('www-authenticate')
      // The child process runs with the `Headers` and `Request` of whatwg-fetch, as React Native does.
      const output = await Esbuild.build({
        bundle: true,
        format: 'esm',
        logLevel: 'silent',
        platform: 'node',
        stdin: {
          contents: [
            "import { Address, Secp256k1 } from 'ox'",
            "import { KeyAuthorization } from 'ox/tempo'",
            "import { http } from 'viem'",
            "import * as Polyfill from 'whatwg-fetch'",
            "import * as Accounts from '../Accounts.ts'",
            "import * as Dpop from '../internal/Dpop.ts'",
            "import { viem } from '../plugins/viem.ts'",
            "import * as Session from '../Session.ts'",
            "import * as Store from '../Store.ts'",
            "import { mpp } from './index.ts'",
            'globalThis.Headers = Polyfill.Headers',
            'globalThis.Request = Polyfill.Request',
            'const dpop = await Dpop.create()',
            "const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url')",
            "const accessToken = [encode({ alg: 'RS256', typ: 'at+jwt' }), encode({ cnf: { jkt: Dpop.thumbprint(dpop) }, exp: Math.floor(Date.now() / 1000) + 3600, sub: 'user_1' }), 'signature'].join('.')",
            'const owner = Secp256k1.randomPrivateKey()',
            'const privateKey = Secp256k1.randomPrivateKey()',
            "const authorization = KeyAuthorization.from({ address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })), chainId: 42431n, expiry: Math.floor(Date.now() / 1000) + 3600, type: 'secp256k1' })",
            'const store = Store.memory()',
            'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]\', {',
            "  state: { session: Session.from({ accessKey: { account: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: owner })), chainId: 42431, keyAuthorization: KeyAuthorization.toRpc(KeyAuthorization.from(authorization, { signature: Secp256k1.sign({ payload: KeyAuthorization.getSignPayload(authorization), privateKey: owner }) })), privateKey }, accessToken, expiresAt: Date.now() + 3600000, user: { email: 'user@example.com', id: 'user_1' } }) },",
            '  version: 0,',
            '})',
            'let refused = false',
            'const requests = []',
            'const accounts = Accounts.create({',
            '  chain: 42431,',
            "  clientId: 'https://app.example.com',",
            '  dpop,',
            '  plugins: [',
            "    viem({ transport: http('http://127.0.0.1:9') }),",
            '    mpp({',
            "      // React Native's fetch reads the request again, as whatwg-fetch does, and refuses a read one.",
            '      fetch: (input, init) => {',
            '        const request = new Polyfill.Request(input, init)',
            "        const paid = request.headers.has('payment-authorization')",
            "        requests.push(request.method + ' ' + request.headers.get('authorization')?.split(' ')[0] + (paid ? ' paid' : ''))",
            `        if (${kind === 'paid'} && !paid) return Promise.resolve(new Response(null, { headers: { 'www-authenticate': ${JSON.stringify(challenge)} }, status: 402 }))`,
            '        if (!refused) {',
            '          refused = true',
            "          return Promise.resolve(new Response(null, { headers: { 'dpop-nonce': 'nonce-1', 'www-authenticate': 'DPoP error=\"use_dpop_nonce\"' }, status: 401 }))",
            '        }',
            '        return Promise.resolve(Response.json({ ok: true }))',
            '      },',
            "      identity: { scope: ['https://mpp.test'] },",
            '    }),',
            '  ],',
            '  store,',
            "  url: 'http://127.0.0.1:9',",
            '})',
            "const response = await accounts.mpp().fetch('https://mpp.test/notes', { body: '', method: 'POST' }).then((response) => response.status, (error) => String(error))",
            'process.stdout.write(JSON.stringify({ requests, response }))',
            'process.exit(0)',
          ].join('\n'),
          loader: 'ts',
          resolveDir: import.meta.dirname,
        },
        write: false,
      })
      const result = ChildProcess.spawnSync(
        process.execPath,
        ['--input-type=module'],
        { encoding: 'utf8', input: output.outputFiles[0]!.text },
      )
      if (result.status !== 0) throw new Error(result.stderr)

      const answer = JSON.parse(result.stdout) as unknown
      if (kind === 'paid')
        expect(answer).toMatchInlineSnapshot(`
          {
            "requests": [
              "POST DPoP",
              "POST DPoP paid",
              "POST DPoP paid",
            ],
            "response": 200,
          }
        `)
      else
        expect(answer).toMatchInlineSnapshot(`
        {
          "requests": [
            "POST DPoP",
            "POST DPoP",
          ],
          "response": 200,
        }
      `)
    },
  )

  test('sends a POST of a session manager once more after a DPoP nonce refusal, and one with an empty body or a form once, with the `Request` of React Native and no global `ReadableStream`', async () => {
    // The child process runs with the `Headers` and `Request` of whatwg-fetch, as React Native does.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import { Address, Secp256k1 } from 'ox'",
          "import { KeyAuthorization } from 'ox/tempo'",
          "import { http } from 'viem'",
          "import * as Polyfill from 'whatwg-fetch'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Dpop from '../internal/Dpop.ts'",
          "import { viem } from '../plugins/viem.ts'",
          "import * as Session from '../Session.ts'",
          "import * as Store from '../Store.ts'",
          "import { mpp } from './index.ts'",
          'globalThis.Headers = Polyfill.Headers',
          'globalThis.Request = Polyfill.Request',
          '// Node reads the global `ReadableStream` as it loads its fetch, which the first read of a class does.',
          'void globalThis.Response',
          'delete globalThis.ReadableStream',
          '// The `FormData` of React Native lists its parts only.',
          'globalThis.FormData = class { getParts() { return [] } }',
          'const dpop = await Dpop.create()',
          "const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url')",
          "const accessToken = [encode({ alg: 'RS256', typ: 'at+jwt' }), encode({ cnf: { jkt: Dpop.thumbprint(dpop) }, exp: Math.floor(Date.now() / 1000) + 3600, sub: 'user_1' }), 'signature'].join('.')",
          'const owner = Secp256k1.randomPrivateKey()',
          'const privateKey = Secp256k1.randomPrivateKey()',
          "const authorization = KeyAuthorization.from({ address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })), chainId: 42431n, expiry: Math.floor(Date.now() / 1000) + 3600, type: 'secp256k1' })",
          'const store = Store.memory()',
          'await store.setItem(\'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]\', {',
          "  state: { session: Session.from({ accessKey: { account: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: owner })), chainId: 42431, keyAuthorization: KeyAuthorization.toRpc(KeyAuthorization.from(authorization, { signature: Secp256k1.sign({ payload: KeyAuthorization.getSignPayload(authorization), privateKey: owner }) })), privateKey }, accessToken, expiresAt: Date.now() + 3600000, user: { email: 'user@example.com', id: 'user_1' } }) },",
          '  version: 0,',
          '})',
          'const requests = []',
          'const accounts = Accounts.create({',
          '  chain: 42431,',
          "  clientId: 'https://app.example.com',",
          '  dpop,',
          '  plugins: [',
          "    viem({ transport: http('http://127.0.0.1:9') }),",
          '    mpp({',
          "      // React Native's fetch reads the request again, as whatwg-fetch does, and refuses a read one.",
          '      fetch: (input, init) => {',
          '        const request = new Polyfill.Request(input, init)',
          '        requests.push(request._bodyText)',
          '        const refused = refuses',
          '        refuses = false',
          "        if (refused) return Promise.resolve(new Response(null, { headers: { 'dpop-nonce': 'nonce-' + requests.length, 'www-authenticate': 'DPoP error=\"use_dpop_nonce\"' }, status: 401 }))",
          '        return Promise.resolve(new Response(null))',
          '      },',
          "      identity: { scope: ['https://api.example.com'] },",
          '    }),',
          '  ],',
          '  store,',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'const manager = accounts.mpp.session()',
          'let refuses = true',
          "const url = 'https://api.example.com/notes'",
          '// The endpoint refuses the first request of each call.',
          'const send = (...args) => (refuses = true) && manager.fetch(...args).then((response) => response.status, (error) => String(error))',
          "const post = (body) => send(url, { body, method: 'POST' })",
          "const response = [await post('text'), await post('')]",
          "response.push(await send(new Request(url, { body: 'text', method: 'POST' })), await send(new Request(url, { body: '', method: 'POST' })))",
          'response.push(await post(new FormData()))',
          'process.stdout.write(JSON.stringify({ requests, response }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )
    if (result.status !== 0) throw new Error(result.stderr)

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "requests": [
          "text",
          "text",
          "",
          "text",
          "",
          null,
        ],
        "response": [
          200,
          401,
          401,
          401,
          401,
        ],
      }
    `)
  })

  test.each(['adopted', 'bearer', 'resource'] as const)(
    'answers a refusal of a request of a session manager after the session received other tokens: %s',
    async (kind) => {
      const dpop = await Dpop.create()
      const memory = Store.memory()
      const held = session({ chainId: 1337, expiry: 3600 })
      const requests: string[] = []
      let origin = ''
      // Version 1 is the token of the request, version 2 the one of another process, and version 3
      // the one that a refresh with a request receives.
      const token = (version: number) =>
        [
          { alg: 'RS256', typ: 'at+jwt' },
          {
            aud:
              kind === 'resource' && version === 2
                ? [origin, 'https://other.example']
                : [origin],
            ...(kind === 'bearer' && version === 2
              ? {}
              : { cnf: { jkt: Dpop.thumbprint(dpop) } }),
            exp: Math.floor(Date.now() / 1000) + 3600,
            iss: origin,
            sub: 'user_1',
            version,
          },
        ]
          .map((part) =>
            Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
          )
          .concat('signature')
          .join('.')
      // Another process saves its tokens after a request read its access token.
      const receive = async () => {
        const arrived = Date.now()
        await expect.poll(() => Date.now()).toBeGreaterThan(arrived)
        await save(2)
      }
      let replace = receive
      const server = Http.createServer((request, response) => {
        const { pathname } = new URL(request.url ?? '/', 'http://localhost')
        if (pathname === '/oauth2/revoke') return response.end()
        if (pathname === '/oauth2/token') {
          requests.push('POST /oauth2/token')
          response.setHeader('content-type', 'application/json')
          return response.end(
            JSON.stringify({
              access_token: token(3),
              expires_in: 3600,
              refresh_token: 'refresh-token-3',
              token_type: 'DPoP',
            }),
          )
        }
        const [scheme, value] = (request.headers.authorization ?? '').split(' ')
        const { version } = JSON.parse(
          Base64.toString(value?.split('.')[1] ?? ''),
        ) as { version: number }
        const refuse = (error: string) => {
          response.writeHead(401, {
            'dpop-nonce': 'nonce-1',
            'www-authenticate': `DPoP error="${error}"`,
          })
          response.end()
        }
        // Only the request of `session.fetch` reads this path.
        if (pathname === '/me')
          return version === 1
            ? void receive().then(() => refuse('invalid_token'))
            : response.end('me')
        requests.push(
          `${scheme} token ${version}${request.headers.dpop ? ' with a proof' : ''}`,
        )
        if (version === 1)
          return void replace().then(() =>
            refuse(kind === 'bearer' ? 'use_dpop_nonce' : 'invalid_token'),
          )
        if (version === 2 && kind === 'adopted') return refuse('invalid_token')
        response.end('notes')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      origin = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
      onTestFinished(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
      )
      const save = (version: number) =>
        memory.setItem(
          `tempo-id:session:["${origin}","https://app.example.com",1337]`,
          {
            state: {
              session: {
                ...held,
                accessToken: token(version),
                expiresAt: Date.now() + 3_600_000,
                receivedAt: Date.now(),
                refreshToken: `refresh-token-${version}`,
              },
            },
            version: 0,
          },
        )
      await save(1)
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        dpop,
        plugins: [
          viem({ transport: http('http://127.0.0.1:9') }),
          mpp({ identity: { scope: [origin] } }),
        ],
        // The store holds no lock and sends no change, as a store of another process.
        store: Store.from({
          getItem: (item) => memory.getItem(item),
          removeItem: (item) => memory.removeItem(item),
          setItem: (item, value) => memory.setItem(item, value),
        }),
        url: origin,
      })
      await accounts.session.get()
      // Another call of the instance adopts the tokens during the request, except those of another
      // resource, which the refresh of the request itself adopts.
      if (kind !== 'resource')
        replace = async () => {
          await accounts.session.fetch({ url: `${origin}/me` })
        }

      const response = await accounts.mpp.session().fetch(`${origin}/notes`)

      const outcome = [...requests, String(response.status)].join(', ')
      if (kind === 'adopted')
        expect(outcome).toMatchInlineSnapshot(
          `"DPoP token 1 with a proof, DPoP token 2 with a proof, POST /oauth2/token, DPoP token 3 with a proof, 200"`,
        )
      else if (kind === 'bearer')
        expect(outcome).toMatchInlineSnapshot(
          `"DPoP token 1 with a proof, Bearer token 2, 200"`,
        )
      else
        expect(outcome).toMatchInlineSnapshot(
          `"DPoP token 1 with a proof, 401"`,
        )
    },
  )

  test('sends a `Blob` of a session manager once, also in a form, when the endpoint refuses its DPoP nonce', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const accounts = instance({
      dpop,
      fetch: api.fetch,
      identity: { scope: ['https://api.example.com'] },
      store,
    })
    const form = new FormData()
    form.set('file', new Blob(['form']))
    const statuses: number[] = []
    for (const body of [new Blob(['upload']), form]) {
      const response = await accounts.mpp
        .session()
        .fetch('https://api.example.com/notes', { body, method: 'POST' })
      statuses.push(response.status)
      // A direct request changes the nonce of the API, so it refuses the next one too.
      await api.fetch('https://api.example.com/notes')
    }

    expect(statuses).toMatchInlineSnapshot(`
      [
        401,
        401,
      ]
    `)
  })

  test('cancels the body of a `use_dpop_nonce` refusal of an origin of `identity.scope` when the session signed out during the request', async () => {
    const { dpop, store } = await dpopSession()
    let cancelled = false
    const accounts: ReturnType<typeof instance> = instance({
      dpop,
      fetch: async () => {
        await accounts.signOut()
        const body = new ReadableStream({
          cancel() {
            cancelled = true
          },
        })
        return new Response(body, {
          headers: {
            'dpop-nonce': 'nonce-1',
            'www-authenticate': 'DPoP error="use_dpop_nonce"',
          },
          status: 401,
        })
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const error = await accounts
      .mpp()
      .fetch('https://api.example.com/notes')
      .catch((error: unknown) => error)

    expect({ cancelled, error }).toMatchInlineSnapshot(`
      {
        "cancelled": true,
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('sends the same payment credential once more to an origin of `identity.scope` whose DPoP nonce changed since its challenge, except of an MCP call, and pays no second challenge', async () => {
    // Runs a payment at an endpoint whose nonce changes after its challenge. The endpoint answers the
    // second send of the credential with `answer`: its content, another refusal, or a new challenge.
    async function run(
      answer: 'challenge' | 'content' | 'refusal',
      init: RequestInit = {},
      header = 'payment-authorization',
    ) {
      const { dpop, store } = await dpopSession()
      const endpoint = server({ requiresAuth: true })
      const credentials: (string | null)[] = []
      const requests: string[] = []
      let nonce = 'nonce-1'
      const accounts = instance({
        dpop,
        fetch: async (input, init) => {
          const request = new Request(input, init)
          const value = request.headers.get(header)
          const credential = value?.startsWith('Payment ') ? value : null
          const proof = request.headers.get('dpop') ?? ''
          const sent = JSON.parse(
            Base64.toString(proof.split('.')[1] ?? ''),
          ) as { nonce?: string | undefined }
          const refused = sent.nonce !== nonce
          requests.push(
            `${credential ? 'paid' : 'unpaid'} ${sent.nonce} ${refused ? 'refused' : 'accepted'}`,
          )
          if (credential) credentials.push(credential)
          if (refused) {
            const response = new Response(null, {
              headers: {
                'dpop-nonce': nonce,
                'www-authenticate': 'DPoP error="use_dpop_nonce"',
              },
              status: 401,
            })
            if (credential && answer === 'refusal') nonce = 'nonce-3'
            return response
          }
          if (credential && answer === 'content') return new Response('paid')
          nonce = 'nonce-2'
          const headers = new Headers(request.headers)
          headers.delete('payment-authorization')
          const response = await endpoint.fetch(
            new Request(request, { headers }),
          )
          // A challenge names the header of its credential.
          return new Response(response.body, {
            headers: {
              'www-authenticate': response.headers
                .get('www-authenticate')!
                .replace(/header="[^"]*"/, `header="${header}"`),
            },
            status: response.status,
          })
        },
        identity: { scope: ['https://mpp.test'] },
        store,
      })
      const response = await accounts.fetch('https://mpp.test/fortune', init)
      return {
        credentials: new Set(credentials).size,
        requests,
        status: response.status,
      }
    }

    const headers = { accept: 'application/json, text/event-stream' }
    const [challenge, content, mcp, named, refusal, streams] =
      await Promise.all([
        run('challenge'),
        run('content'),
        run('content', {
          body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/list' }),
          headers,
          method: 'POST',
        }),
        run(
          'content',
          {
            body: JSON.stringify({
              id: 1,
              jsonrpc: '2.0',
              method: 'tools/list',
            }),
            headers,
            method: 'POST',
          },
          'Accept',
        ),
        run('refusal'),
        run('content', { headers }),
      ])

    // The credential in `Accept` replaces the value that names the MCP call.
    expect(named).toMatchInlineSnapshot(`
      {
        "credentials": 1,
        "requests": [
          "unpaid undefined refused",
          "unpaid nonce-1 accepted",
          "paid nonce-1 refused",
        ],
        "status": 401,
      }
    `)
    expect(streams).toMatchInlineSnapshot(`
      {
        "credentials": 1,
        "requests": [
          "unpaid undefined refused",
          "unpaid nonce-1 accepted",
          "paid nonce-1 refused",
          "paid nonce-2 accepted",
        ],
        "status": 200,
      }
    `)
    expect({ challenge, content, mcp, refusal }).toMatchInlineSnapshot(`
      {
        "challenge": {
          "credentials": 1,
          "requests": [
            "unpaid undefined refused",
            "unpaid nonce-1 accepted",
            "paid nonce-1 refused",
            "paid nonce-2 accepted",
          ],
          "status": 401,
        },
        "content": {
          "credentials": 1,
          "requests": [
            "unpaid undefined refused",
            "unpaid nonce-1 accepted",
            "paid nonce-1 refused",
            "paid nonce-2 accepted",
          ],
          "status": 200,
        },
        "mcp": {
          "credentials": 1,
          "requests": [
            "unpaid undefined refused",
            "unpaid nonce-1 accepted",
            "paid nonce-1 refused",
          ],
          "status": 401,
        },
        "refusal": {
          "credentials": 1,
          "requests": [
            "unpaid undefined refused",
            "unpaid nonce-1 accepted",
            "paid nonce-1 refused",
            "paid nonce-2 refused",
          ],
          "status": 401,
        },
      }
    `)
  })

  test('cancels the body of the refusal of a paid request when its resend fails', async () => {
    const { dpop, store } = await dpopSession()
    const endpoint = server({ requiresAuth: true })
    let cancelled = false
    let paid = 0
    const accounts = instance({
      dpop,
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (!request.headers.has('payment-authorization'))
          return await endpoint.fetch(request)
        if (++paid === 2) throw new TypeError('fetch failed')
        const body = new ReadableStream({
          cancel() {
            cancelled = true
          },
        })
        return new Response(body, {
          headers: {
            'dpop-nonce': 'nonce-1',
            'www-authenticate': 'DPoP error="use_dpop_nonce"',
          },
          status: 401,
        })
      },
      identity: { scope: ['https://mpp.test'] },
      store,
    })

    const error = await accounts
      .fetch('https://mpp.test/fortune')
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[TypeError: fetch failed]`)
    expect(cancelled).toMatchInlineSnapshot(`true`)
  })

  test('sends a request with an x402 payment header to an origin of `identity.scope` once, at a `use_dpop_nonce` refusal, as mppx sends a paid request', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const accounts = instance({
      dpop,
      fetch: api.fetch,
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const responses = await Promise.all(
      ['PAYMENT-SIGNATURE', 'X-PAYMENT'].map((header) =>
        accounts.mpp().fetch('https://api.example.com/notes', {
          headers: { [header]: 'credential' },
        }),
      ),
    )

    expect({
      requests: api.requests.length,
      statuses: responses.map((response) => response.status),
    }).toMatchInlineSnapshot(`
      {
        "requests": 2,
        "statuses": [
          401,
          401,
        ],
      }
    `)
  })

  test('sends a request to an origin of `identity.scope` that refuses each nonce with `use_dpop_nonce` twice from `fetch`, as mppx sends it without the wrapper', async () => {
    const { dpop, store } = await dpopSession()
    const requests: (string | undefined)[] = []
    const accounts = instance({
      dpop,
      fetch: (input, init) => {
        const proof = new Request(input, init).headers.get('dpop') ?? ''
        const { nonce } = JSON.parse(
          Base64.toString(proof.split('.')[1] ?? ''),
        ) as { nonce?: string | undefined }
        requests.push(nonce)
        return Promise.resolve(
          Response.json(
            { error: 'use_dpop_nonce' },
            {
              headers: {
                'dpop-nonce': `nonce-${requests.length}`,
                'www-authenticate': 'DPoP error="use_dpop_nonce"',
              },
              status: 401,
            },
          ),
        )
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const response = await accounts.mpp().fetch('https://api.example.com/notes')

    expect({ requests, status: response.status }).toMatchInlineSnapshot(`
      {
        "requests": [
          undefined,
          "nonce-1",
        ],
        "status": 401,
      }
    `)
  })

  test('returns the response of the resend at a `use_dpop_nonce` refusal of an origin of `identity.scope` while the fetch of the app holds a copy of the refusal unread', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const copies: Response[] = []
    const accounts = instance({
      dpop,
      fetch: async (input, init) => {
        const response = await api.fetch(input, init)
        copies.push(response.clone())
        return response
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const response = await accounts.mpp().fetch('https://api.example.com/notes')

    expect({
      body: await response.text(),
      requests: api.requests.length,
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "body": "free",
        "requests": 2,
        "status": 200,
      }
    `)
  })

  test('sends the requests of a payer with `identity.scope` through the fetch that an mppx fetch wrapper wraps, as mppx does without `identity.scope`', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    // A payment-aware fetch, such as the one of `Mppx.create`, pays a 402 with its own signer.
    const wrapped = Object.assign(
      (): Promise<Response> =>
        Promise.reject(new Error('The mppx fetch wrapper received a request.')),
      { [Symbol.for('mppx.fetch.wrapper')]: api.fetch },
    )
    const accounts = instance({
      dpop,
      fetch: wrapped,
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const response = await accounts.mpp().fetch('https://api.example.com/notes')

    expect({
      nonces: api.requests.map((request) => request.nonce),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "nonces": [
          undefined,
          "nonce-1",
        ],
        "status": 200,
      }
    `)
  })

  test('returns the response of a request to an origin of `identity.scope` whose `DPoP-Nonce` it reads where the getter of `location` throws, as in Deno without `--location`', async () => {
    const { dpop, store } = await dpopSession()
    const api = nonceApi()
    const accounts = instance({
      dpop,
      fetch: api.fetch,
      identity: { scope: ['https://api.example.com'] },
      store,
    })
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      get() {
        throw new ReferenceError(
          'Access to "location", run again with --location <href>.',
        )
      },
    })

    const response = await accounts
      .mpp()
      .fetch('https://api.example.com/notes')
      .finally(() => {
        delete (globalThis as { location?: unknown }).location
      })

    expect({
      nonces: api.requests.map((request) => request.nonce),
      status: response.status,
    }).toMatchInlineSnapshot(`
      {
        "nonces": [
          undefined,
          "nonce-1",
        ],
        "status": 200,
      }
    `)
  })

  test('sends the paid retry without identity once the session can no longer read its access token', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    await store.setItem(name, {
      state: {
        session: { ...session({ expiry: 3600, owner }), idToken: 'id-token' },
      },
      version: 0,
    })
    const gate = Promise.withResolvers<void>()
    const endpoint = server({ hold: gate.promise, requiresAuth: true })
    const accounts = instance({
      fetch: endpoint.fetch,
      identity: { scope: ['https://mpp.test'] },
      store,
    })

    const response = accounts.mpp().fetch('https://mpp.test/fortune')
    await expect.poll(() => endpoint.requests.length).toBe(1)
    // An access token at its expiry needs a refresh, and nothing listens at Tempo ID's URL.
    await accounts.renew.commit({
      ...session({ expiry: 3600, owner }),
      expiresAt: Date.now(),
    })
    gate.resolve()
    expect((await response).status).toBe(402)

    expect(
      endpoint.requests.map((request) => [
        request.headers.get('authorization'),
        request.headers.get('tempo-id-token'),
        request.headers.has('payment-authorization'),
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "Bearer access-token",
          "id-token",
          false,
        ],
        [
          null,
          null,
          true,
        ],
        [
          null,
          null,
          true,
        ],
        [
          null,
          null,
          true,
        ],
      ]
    `)
  })

  test.each([
    { by: 'the instance', resource: 'another' },
    { by: 'the instance', resource: 'the same' },
    { by: 'another process on the store', resource: 'another' },
    { by: 'another process on the store', resource: 'the same' },
  ] as const)(
    'sends the tokens of the session to an origin of `identity.scope` with the paid retry only for the resource that the request started with: $by signs in for $resource resource during the request',
    async ({ by, resource }) => {
      const owner = Secp256k1.randomPrivateKey()
      const first = resourceSession({ id: 'first', owner })
      const second = resourceSession({
        id: 'second',
        owner,
        resource:
          resource === 'another' ? 'https://other.example/mcp' : undefined,
      })
      const memory = Store.memory()
      await memory.setItem(name, { state: { session: first }, version: 0 })
      const endpoint = await identityApi({
        // The user signs in again while the request waits for its challenge.
        async unpaid() {
          if (by === 'the instance') await accounts.renew.commit(second)
          else
            await memory.setItem(name, {
              state: { session: second },
              version: 0,
            })
        },
      })
      const accounts = instance({
        identity: { scope: [endpoint.origin] },
        // The store sends no change, as a store of another process.
        store: Store.from({
          getItem: (key) => memory.getItem(key),
          removeItem: (key) => memory.removeItem(key),
          setItem: (key, value) => memory.setItem(key, value),
        }),
      })

      const response = await accounts.fetch(`${endpoint.origin}/fortune`)

      expect(response.status).toMatchInlineSnapshot(`200`)
      if (resource === 'another')
        expect(endpoint.requests).toMatchInlineSnapshot(`
          [
            "unpaid, access token: first, ID token: first",
            "paid, access token: undefined, ID token: undefined",
          ]
        `)
      else
        expect(endpoint.requests).toMatchInlineSnapshot(`
        [
          "unpaid, access token: first, ID token: first",
          "paid, access token: second, ID token: second",
        ]
      `)
    },
  )

  test('sends no access token of another resource with the paid retry when another sign-in for the resource of the request lands at any point of the read of the access token', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const paid = new Set<string | undefined>()

    // Each run signs in again later by one turn of the microtask queue, from before the read of the
    // access token to after the paid retry.
    for (let turns = 0; turns < 80; turns++) {
      const memory = Store.memory()
      await memory.setItem(name, {
        state: { session: resourceSession({ id: 'first', owner }) },
        version: 0,
      })
      let status: 'armed' | 'idle' = 'idle'
      let renewal: Promise<void> | undefined
      const endpoint = await identityApi({
        async unpaid() {
          await accounts.renew.commit(
            resourceSession({
              id: 'second',
              owner,
              resource: 'https://other.example/mcp',
            }),
          )
          status = 'armed'
        },
      })
      const accounts = instance({
        identity: { scope: [endpoint.origin] },
        store: Store.from({
          async getItem(key) {
            const value = await memory.getItem(key)
            // The charge reads the session before the access key signs.
            if (status === 'armed' && key === name) {
              status = 'idle'
              renewal = (async () => {
                for (let turn = 0; turn < turns; turn++) await Promise.resolve()
                await accounts.renew.commit(
                  resourceSession({ id: 'third', owner }),
                )
              })()
            }
            return value
          },
          removeItem: (key) => memory.removeItem(key),
          setItem: (key, value) => memory.setItem(key, value),
        }),
      })

      await accounts.fetch(`${endpoint.origin}/fortune`)
      await renewal
      paid.add(endpoint.requests[1])
    }

    expect([...paid]).toMatchInlineSnapshot(`
      [
        "paid, access token: third, ID token: third",
        "paid, access token: undefined, ID token: undefined",
      ]
    `)
  })

  test('sends a request that carries a payment credential to an origin of `identity.scope` once, without the tokens of a sign-in for another resource during the call', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: resourceSession({ id: 'first', owner }) },
      version: 0,
    })
    const endpoint = await identityApi({ free: true })
    const accounts = instance({
      identity: { scope: [endpoint.origin] },
      store,
    })
    await accounts.session.get()

    const pending = Promise.all(
      [
        { 'Payment-Authorization': 'Payment credential' },
        { 'PAYMENT-SIGNATURE': 'credential' },
        { 'X-PAYMENT': 'credential' },
      ].map((headers) =>
        accounts
          .fetch(`${endpoint.origin}/notes`, { headers })
          .then((response) => response.status)
          .catch((error: unknown) => error),
      ),
    )
    // The sign-in keeps the access key of the session.
    await accounts.renew.commit({
      ...resourceSession({
        id: 'second',
        owner,
        resource: 'https://other.example/mcp',
      }),
      accessKey: accounts.renew.get()!.accessKey,
    })

    expect(await pending).toMatchInlineSnapshot(`
      [
        200,
        200,
        200,
      ]
    `)
    expect(endpoint.requests).toMatchInlineSnapshot(`
      [
        "paid, access token: undefined, ID token: undefined",
        "paid, access token: undefined, ID token: undefined",
        "paid, access token: undefined, ID token: undefined",
      ]
    `)
  })

  test('sends no request to an origin of `identity.scope` for a call that starts before a sign-in for another resource, and sends the new tokens with the next call', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const first = resourceSession({ id: 'first', owner })
    const store = Store.memory()
    await store.setItem(name, { state: { session: first }, version: 0 })
    const endpoint = await identityApi()
    const accounts = instance({
      identity: { scope: [endpoint.origin] },
      store,
    })
    await accounts.session.get()

    const pending = accounts
      .fetch(`${endpoint.origin}/fortune`)
      .catch((error: unknown) => error)
    // The sign-in keeps the access key of the session.
    await accounts.renew.commit({
      ...resourceSession({
        id: 'second',
        owner,
        resource: 'https://other.example/mcp',
      }),
      accessKey: accounts.renew.get()!.accessKey,
    })
    const error = await pending
    const before = endpoint.requests.length
    await accounts.fetch(`${endpoint.origin}/fortune`)

    expect({ before, error }).toMatchInlineSnapshot(`
      {
        "before": 0,
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
    expect(endpoint.requests).toMatchInlineSnapshot(`
      [
        "unpaid, access token: second, ID token: second",
        "paid, access token: second, ID token: second",
      ]
    `)
  })

  test('sends no token from a session manager to an origin of `identity.scope` after a sign-in for another resource, and sends the new tokens from a later manager', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: resourceSession({ id: 'first', owner }) },
      version: 0,
    })
    const endpoint = await identityApi({ free: true })
    const accounts = instance({
      identity: { scope: [endpoint.origin] },
      store,
    })
    await accounts.session.get()
    const manager = accounts.mpp.session()

    await manager.fetch(`${endpoint.origin}/notes`)
    // A refresh keeps the resource, so the manager sends the new tokens.
    await accounts.renew.commit(resourceSession({ id: 'refreshed', owner }))
    await manager.fetch(`${endpoint.origin}/notes`)
    await accounts.renew.commit(
      resourceSession({
        id: 'second',
        owner,
        resource: 'https://other.example/mcp',
      }),
    )
    const error = await manager
      .fetch(`${endpoint.origin}/notes`)
      .catch((error: unknown) => error)
    // A request with a credential, such as the close of a channel, goes out without the tokens.
    await manager.fetch(`${endpoint.origin}/close`, {
      headers: { 'Payment-Authorization': 'Payment credential' },
      method: 'POST',
    })
    await accounts.mpp.session().fetch(`${endpoint.origin}/notes`)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect(endpoint.requests).toMatchInlineSnapshot(`
      [
        "unpaid, access token: first, ID token: first",
        "unpaid, access token: refreshed, ID token: refreshed",
        "paid, access token: undefined, ID token: undefined",
        "unpaid, access token: second, ID token: second",
      ]
    `)
  })

  test('sends no token to an origin of `identity.scope` with the retry of a spent limit once another process on the store signs in for another resource', async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const owner = Secp256k1.randomPrivateKey()
    const memory = Store.memory()
    await memory.setItem(name, {
      state: {
        session: resourceSession({
          id: 'first',
          limits: [{ limit: 1_000_000n, token }],
          owner,
        }),
      },
      version: 0,
    })
    const endpoint = await identityApi({ amount: '0.5' })
    // The node refuses the charge for the spent limit of the first access key, once another process
    // saved its session, whose access key holds a limit that covers the charge.
    const transport = custom(
      {
        async request(request: { method: string }) {
          if (request.method !== 'eth_fillTransaction')
            throw new Error(`The node does not answer ${request.method}.`)
          await memory.setItem(name, {
            state: {
              session: resourceSession({
                id: 'second',
                limits: [{ limit: 10_000_000n, token }],
                owner,
                resource: 'https://other.example/mcp',
              }),
            },
            version: 0,
          })
          throw new RpcRequestError({
            body: request,
            error: {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.accountKeychain,
                errorName: 'SpendingLimitExceeded',
              }),
              message: 'execution reverted',
            },
            url: 'http://127.0.0.1:9',
          })
        },
      },
      { retryCount: 0 },
    )
    const codes: unknown[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        viem({ transport }),
        device({ onCode: (code) => void codes.push(code) }),
        mpp({ identity: { scope: [endpoint.origin] } }),
      ],
      // The store sends no change, as a store of another process.
      store: Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts
      .fetch(`${endpoint.origin}/fortune`)
      .catch((error: unknown) => error)

    expect({ codes, error: (error as Error).name }).toMatchInlineSnapshot(`
      {
        "codes": [],
        "error": "Accounts.SignedOutError",
      }
    `)
    expect(endpoint.requests).toMatchInlineSnapshot(`
      [
        "unpaid, access token: first, ID token: first",
      ]
    `)
  })

  test('sends no request from a session manager that starts during the renewal of an expired session to an origin of `identity.scope` once another process on the store signs in for another resource, and sends the new tokens from a later manager', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const memory = Store.memory()
    const save = (session: Session.Any) =>
      memory.setItem(name, { state: { session }, version: 0 })
    await save({
      ...resourceSession({ id: 'first', owner }),
      accessKey: session({ expiry: -60, owner }).accessKey,
    })
    const endpoint = await identityApi({ free: true })
    const accounts = instance({
      identity: { scope: [endpoint.origin] },
      // The store sends no change, as a store of another process.
      store: Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value) => memory.setItem(key, value),
      }),
    })
    // The read keeps the session, whose access key expired, for its renewal.
    await accounts.session.get()
    await save(
      resourceSession({
        id: 'second',
        owner,
        resource: 'https://other.example/mcp',
      }),
    )
    const manager = accounts.mpp.session()

    const error = await manager
      .fetch(`${endpoint.origin}/notes`)
      .catch((error: unknown) => error)
    await accounts.mpp.session().fetch(`${endpoint.origin}/notes`)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
    expect(endpoint.requests).toMatchInlineSnapshot(`
      [
        "unpaid, access token: second, ID token: second",
      ]
    `)
  })

  test.each([
    { credential: false, scoped: false },
    { credential: true, scoped: true },
  ])(
    'sends the first request of a session manager that starts during the renewal of an expired session, without the tokens of another process on the store that signs in for another resource: %j',
    async ({ credential, scoped }) => {
      const owner = Secp256k1.randomPrivateKey()
      const memory = Store.memory()
      const save = (session: Session.Any) =>
        memory.setItem(name, { state: { session }, version: 0 })
      await save({
        ...resourceSession({ id: 'first', owner }),
        accessKey: session({ expiry: -60, owner }).accessKey,
      })
      const endpoint = await identityApi({ free: true })
      const accounts = instance({
        identity: {
          scope: [scoped ? endpoint.origin : 'https://api.example.com'],
        },
        // The store sends no change, as a store of another process.
        store: Store.from({
          getItem: (key) => memory.getItem(key),
          removeItem: (key) => memory.removeItem(key),
          setItem: (key, value) => memory.setItem(key, value),
        }),
      })
      // The read keeps the session, whose access key expired, for its renewal.
      await accounts.session.get()
      await save(
        resourceSession({
          id: 'second',
          owner,
          resource: 'https://other.example/mcp',
        }),
      )

      const response = await accounts.mpp
        .session()
        .fetch(`${endpoint.origin}/notes`, {
          headers: credential
            ? { 'Payment-Authorization': 'Payment credential' }
            : {},
        })

      expect(response.status).toMatchInlineSnapshot(`200`)
      if (credential)
        expect(endpoint.requests).toMatchInlineSnapshot(`
          [
            "paid, access token: undefined, ID token: undefined",
          ]
        `)
      else
        expect(endpoint.requests).toMatchInlineSnapshot(`
        [
          "unpaid, access token: undefined, ID token: undefined",
        ]
      `)
    },
  )

  test('sends the paid retry without identity to an endpoint of `identity.scope` that takes the credential in Authorization', async () => {
    const store = Store.memory()
    await store.setItem(name, {
      state: { session: { ...session({ expiry: 3600 }), idToken: 'id-token' } },
      version: 0,
    })
    const endpoint = server()
    const accounts = instance({
      fetch: endpoint.fetch,
      identity: { scope: ['https://mpp.test'] },
      store,
    })

    // Nothing listens at the endpoint's chain, so it refuses each credential.
    const result = await accounts
      .fetch('https://mpp.test/fortune')
      .then((response) => response.status)
      .catch((error: unknown) => error)

    expect({
      requests: endpoint.requests.map((request) => [
        request.headers.get('authorization')?.split(' ')[0] ?? null,
        request.headers.get('tempo-id-token'),
      ]),
      result,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          [
            "Bearer",
            "id-token",
          ],
          [
            "Payment",
            null,
          ],
          [
            "Payment",
            null,
          ],
          [
            "Payment",
            null,
          ],
        ],
        "result": 402,
      }
    `)
  })

  test('sends a request that carries a payment credential without identity once the session can no longer read its access token', async () => {
    const store = Store.memory()
    // An access token at its expiry needs a refresh, and nothing listens at Tempo ID's URL.
    await store.setItem(name, {
      state: {
        session: {
          ...session({ expiry: 3600 }),
          expiresAt: Date.now(),
          idToken: 'id-token',
        },
      },
      version: 0,
    })
    const requests: Request[] = []
    const accounts = instance({
      fetch: (input, init) => {
        requests.push(new Request(input, init))
        return Promise.resolve(new Response('closed'))
      },
      identity: { scope: ['https://api.example.com'] },
      store,
    })

    const error = await accounts
      .mpp()
      .fetch('https://api.example.com/fortune')
      .catch((error: unknown) => error)
    await accounts.mpp().fetch('https://api.example.com/close', {
      headers: { 'Payment-Authorization': 'Payment credential' },
      method: 'POST',
    })

    expect(error).toBeInstanceOf(Error)
    expect(
      requests.map((request) => [
        request.url,
        request.headers.get('authorization'),
        request.headers.get('tempo-id-token'),
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "https://api.example.com/close",
          null,
          null,
        ],
      ]
    `)
  })

  test('retries a low-balance charge with the device plugin when the viem plugin is absent', async (context) => {
    const token = '0x20c0000000000000000000000000000000000000' as const
    // Tempo localnet's default RPC URL is http://localhost:8545. The node refuses each fill for
    // the balance of the token and reports zero balance on reads.
    const rpcServer = Http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        let payload: unknown
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(
            JSON.stringify({
              error: { code: -32700, message: 'Parse error' },
              id: null,
              jsonrpc: '2.0',
            }),
          )
          return
        }
        const handle = (call: unknown) => {
          if (typeof call !== 'object' || call === null || Array.isArray(call))
            return {
              error: { code: -32600, message: 'Invalid Request' },
              id: null,
              jsonrpc: '2.0',
            }
          const { id = null, method } = call as {
            id?: unknown
            method?: unknown
          }
          if (typeof method !== 'string')
            return {
              error: { code: -32600, message: 'Invalid Request' },
              id,
              jsonrpc: '2.0',
            }
          if (method === 'eth_chainId')
            return { id, jsonrpc: '2.0', result: '0x539' }
          if (method === 'eth_call')
            return {
              id,
              jsonrpc: '2.0',
              result: `0x${'00'.repeat(32)}`,
            }
          if (method === 'eth_fillTransaction')
            return {
              error: {
                code: 3,
                data: encodeErrorResult({
                  abi: Abis.tip20,
                  args: [0n, 1_000_000n, token],
                  errorName: 'InsufficientBalance',
                }),
                message: 'execution reverted',
              },
              id,
              jsonrpc: '2.0',
            }
          return {
            error: { code: -32601, message: `Unexpected: ${method}` },
            id,
            jsonrpc: '2.0',
          }
        }
        const body = Array.isArray(payload)
          ? payload.map(handle)
          : handle(payload)
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(body))
      })
    })
    const listening = await new Promise<boolean>((resolve, reject) => {
      rpcServer.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') resolve(false)
        else reject(error)
      })
      rpcServer.listen(8545, '127.0.0.1', () => resolve(true))
    })
    if (!listening) {
      context.skip()
      return
    }
    onTestFinished(
      () => new Promise<void>((resolve) => rpcServer.close(() => resolve())),
    )

    const deviceRequests: Record<string, string>[] = []
    const tempoId = Http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        if (request.url === '/device/code') {
          const params = new URLSearchParams(
            Buffer.concat(chunks).toString('utf8'),
          )
          deviceRequests.push(Object.fromEntries(params.entries()))
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'This client cannot request funding.',
              reason: 'funding_not_allowed',
            }),
          )
          return
        }
        response.writeHead(404)
        response.end()
      })
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const tempoIdUrl = `http://127.0.0.1:${(tempoId.address() as { port: number }).port}`

    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'charge',
      realm: 'mpp.test',
      request: {
        amount: '1',
        chainId: 1337,
        currency: token,
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    const merchant = Http.createServer((_, response) => {
      response.writeHead(402, {
        'WWW-Authenticate': Challenge.serialize(challenge),
      })
      response.end()
    })
    await new Promise<void>((resolve) =>
      merchant.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => merchant.close(() => resolve())),
    )
    const merchantUrl = `http://127.0.0.1:${(merchant.address() as { port: number }).port}/paid`

    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:${JSON.stringify([tempoIdUrl, 'cli:acme-example', 1337])}`,
      {
        state: {
          session: session({
            chainId: 1337,
            expiry: 3600,
            limits: [{ limit: 10_000_000n, token }],
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => {} }), mpp()],
      store,
      url: tempoIdUrl,
    })
    await accounts.session.get()

    const error = await accounts
      .fetch(merchantUrl)
      .catch((error: unknown) => error)

    expect({
      code: error instanceof Accounts.RequestError ? error.code : undefined,
      fundingHint: deviceRequests[0]?.funding_hint,
      fundingToken: deviceRequests[0]?.funding_token,
      name: error instanceof Error ? error.name : undefined,
      reason: error instanceof Accounts.RequestError ? error.reason : undefined,
      requests: deviceRequests.length,
    }).toMatchInlineSnapshot(`
      {
        "code": "invalid_request",
        "fundingHint": "1",
        "fundingToken": "0x20C0000000000000000000000000000000000000",
        "name": "Accounts.RequestError",
        "reason": "funding_not_allowed",
        "requests": 1,
      }
    `)
  })

  test("returns the endpoint's failure after one charge whose own transaction registered its access key, also once the node misses its receipt", async () => {
    const result = await registration({ other: false })

    expect(result).toMatchInlineSnapshot(`
      {
        "credentials": [
          true,
        ],
        "ranges": [
          {
            "fromBlock": "0x1c7d",
            "toBlock": undefined,
          },
        ],
        "status": 500,
      }
    `)
  })

  test('sends a charge once more without the key authorization once another transaction registered its access key', async () => {
    const result = await registration({ other: true })

    expect(result).toMatchInlineSnapshot(`
      {
        "credentials": [
          true,
          false,
        ],
        "ranges": [
          {
            "fromBlock": "0x1c7d",
            "toBlock": undefined,
          },
        ],
        "status": 200,
      }
    `)
  })

  test('sends a charge once more without the key authorization once another transaction registered its access key in a block above the height that the payer read, also from a node that caps a log read at 1,000 blocks', async () => {
    const result = await registration({ lag: true, other: true })

    expect(result).toMatchInlineSnapshot(`
      {
        "credentials": [
          true,
          false,
        ],
        "ranges": [
          {
            "fromBlock": "0x1c7b",
            "toBlock": undefined,
          },
        ],
        "status": 200,
      }
    `)
  })

  test.each(['error', 'result'] as const)(
    'calls an MCP tool once more without the key authorization once another transaction registered its access key, after a failure as its %s',
    async (tool) => {
      const { credentials, status } = await registration({ other: true, tool })

      expect({ credentials, status }).toMatchInlineSnapshot(`
        {
          "credentials": [
            true,
            false,
          ],
          "status": 200,
        }
      `)
    },
  )

  test.each(['error', 'result'] as const)(
    'calls an MCP tool once for a charge whose own transaction registered its access key, after a failure as its %s',
    async (tool) => {
      const { credentials, status } = await registration({ other: false, tool })

      expect({ credentials, status }).toMatchInlineSnapshot(`
        {
          "credentials": [
            true,
          ],
          "status": 500,
        }
      `)
    },
  )

  test.each(['error', 'result'] as const)(
    'calls an MCP tool once and rejects with Accounts.SignedOutError once another user signs in during the log read, after a failure as its %s',
    async (tool) => {
      const { calls, status } = await registration({
        during: 'sign-in',
        other: true,
        tool,
      })

      expect({ calls, status }).toMatchInlineSnapshot(`
        {
          "calls": [
            "unpaid",
            "paid",
          ],
          "status": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        }
      `)
    },
  )

  test.each(['error', 'result'] as const)(
    "calls an MCP tool once and rejects with the abort's reason once the call's signal aborts during the log read, after a failure as its %s",
    async (tool) => {
      const { calls, status } = await registration({
        during: 'abort',
        other: true,
        tool,
      })

      expect({ calls, status }).toMatchInlineSnapshot(`
        {
          "calls": [
            "unpaid",
            "paid",
          ],
          "status": [Error: The user left the page.],
        }
      `)
    },
  )

  test("calls an MCP tool once for a call that holds the app's own credential, once another transaction registered its access key", async () => {
    const { calls, status } = await registration({
      other: true,
      own: true,
      tool: 'result',
    })

    expect({ calls, status }).toMatchInlineSnapshot(`
      {
        "calls": [
          "unpaid",
          "paid",
        ],
        "status": 500,
      }
    `)
  })

  test.each([
    { limited: true, lost: true },
    { limited: false, lost: true },
    { limited: false, lost: false },
    { concurrent: true, limited: false, lost: true },
    { concurrent: true, limited: false, lost: false },
  ])(
    'sends the next charge at once, without the key authorization, after a charge that registered the access key and whose response failed: %j',
    async (options) => {
      const result = await registration({
        ...options,
        next: true,
        other: false,
      })
      const next = 'next' in result ? result.next : undefined

      // The turn of the failed charge lasts 5 seconds, which the next charge must not wait for.
      expect({
        credentials: result.credentials,
        prompt: !!next && next.duration < 2_500,
        status: next?.status,
      }).toMatchInlineSnapshot(`
        {
          "credentials": [
            true,
            false,
          ],
          "prompt": true,
          "status": 200,
        }
      `)
    },
    15_000,
  )

  test("returns the endpoint's failure once the node answers a registration log whose transaction hash is no string", async () => {
    const result = await registration({ malformed: true, other: true })

    expect(result).toMatchInlineSnapshot(`
      {
        "credentials": [
          true,
        ],
        "ranges": [
          {
            "fromBlock": "0x1c7d",
            "toBlock": undefined,
          },
        ],
        "status": 500,
      }
    `)
  })
})

/** Returns an instance with the `mpp` plugin, whose chain and Tempo ID are at a URL where nothing listens. */
function instance(
  options: {
    chain?: 4217 | 42431 | undefined
    /** The instance's DPoP key. Absent, the instance holds none. */
    dpop?: Dpop.Dpop | undefined
    fetch?: typeof globalThis.fetch | undefined
    identity?: mpp.Identity | undefined
    /** The plugin's hook of the signing account. Absent, the plugin holds none. */
    resolveAccount?: mpp.ResolveAccount | undefined
    store?: Store.Store | undefined
    /** The transport of the chain's clients. Defaults to one to the URL where nothing listens. */
    transport?: Transport | undefined
  } = {},
) {
  return Accounts.create({
    chain: options.chain ?? 42431,
    clientId: 'https://app.example.com',
    ...(options.dpop ? { dpop: options.dpop } : {}),
    guest: true,
    ...(options.store ? { store: options.store } : {}),
    plugins: [
      viem({ transport: options.transport ?? http('http://127.0.0.1:9') }),
      mpp({
        fetch: options.fetch,
        identity: options.identity,
        resolveAccount: options.resolveAccount,
      }),
      renew(),
    ],
    url: 'http://127.0.0.1:9',
  })
}

/**
 * Returns an endpoint that challenges each request for a proof, and records whether each request
 * carries a credential. Nothing listens at its chain's URL, so it refuses each credential, after the
 * access key signed it.
 */
/**
 * Returns a DPoP key, and a store that holds a session whose access token is a DPoP token of the
 * key, which names its thumbprint in `cnf.jkt`.
 */
async function dpopSession() {
  const dpop = await Dpop.create()
  const accessToken = [
    { alg: 'RS256', typ: 'at+jwt' },
    {
      cnf: { jkt: Dpop.thumbprint(dpop) },
      exp: Math.floor(Date.now() / 1000) + 3600,
      sub: 'user_1',
    },
  ]
    .map((part) =>
      Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
    )
    .concat('signature')
    .join('.')
  const store = Store.memory()
  await store.setItem(name, {
    state: { session: { ...session({ expiry: 3600 }), accessToken } },
    version: 0,
  })
  return { dpop, store }
}

/**
 * Returns an API that verifies each DPoP proof and its DPoP token (RFC 9449 §7.1), and requires a
 * nonce (§9). Each response names the nonce of the next proof in `DPoP-Nonce`, so the nonce
 * rotates at each request. `requests` records the body and the proof's nonce of each request, and
 * whether its proof verified.
 */
function nonceApi() {
  let count = 0
  let current: string | undefined
  const requests: {
    body: string
    nonce: string | undefined
    verified: boolean
  }[] = []

  async function verify(request: Request) {
    const proof = request.headers.get('dpop')
    const [scheme, accessToken] = (
      request.headers.get('authorization') ?? ''
    ).split(' ')
    if (!proof || scheme !== 'DPoP' || !accessToken) return undefined
    const [header = '', payload = '', signature = ''] = proof.split('.')
    const { alg, jwk, typ } = JSON.parse(Base64.toString(header)) as {
      alg: string
      jwk: JsonWebKey
      typ: string
    }
    const claims = JSON.parse(Base64.toString(payload)) as {
      ath?: string | undefined
      htm?: string | undefined
      htu?: string | undefined
      nonce?: string | undefined
    }
    const token = JSON.parse(
      Base64.toString(accessToken.split('.')[1] ?? ''),
    ) as { cnf?: { jkt?: string | undefined } | undefined }
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    const signed = await crypto.subtle.verify(
      { hash: 'SHA-256', name: 'ECDSA' },
      key,
      new Uint8Array(Base64.toBytes(signature)),
      new Uint8Array(Bytes.fromString(`${header}.${payload}`)),
    )
    const digest = (value: string) =>
      Base64.fromBytes(Hash.sha256(Bytes.fromString(value)), {
        pad: false,
        url: true,
      })
    // The thumbprint of an EC key hashes its required members in this order (RFC 7638 §3.2).
    const { crv, kty, x, y } = jwk
    const url = new URL(request.url)
    if (
      alg !== 'ES256' ||
      typ !== 'dpop+jwt' ||
      !signed ||
      claims.ath !== digest(accessToken) ||
      claims.htm !== request.method ||
      claims.htu !== `${url.origin}${url.pathname}` ||
      token.cnf?.jkt !== digest(JSON.stringify({ crv, kty, x, y }))
    )
      return undefined
    return { nonce: claims.nonce }
  }

  async function fetch(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input, init)
    const proof = await verify(request)
    requests.push({
      body: await request.text(),
      nonce: proof?.nonce,
      verified: proof !== undefined,
    })
    const accepted = current !== undefined && proof?.nonce === current
    current = `nonce-${++count}`
    if (accepted)
      return new Response('free', { headers: { 'dpop-nonce': current } })
    const error = proof ? 'use_dpop_nonce' : 'invalid_dpop_proof'
    return Response.json(
      { error },
      {
        headers: {
          'dpop-nonce': current,
          'www-authenticate': `DPoP error="${error}"`,
        },
        status: 401,
      },
    )
  }

  return { fetch, requests }
}

function server(
  options: {
    /** The amount of the charge, in the units of its token. Defaults to `'0'`, a proof. */
    amount?: string | undefined
    /** The challenge text that the credential echoes. */
    description?: string | undefined
    hold?: Promise<void> | undefined
    /** The realm of the challenges. Defaults to `'mpp.test'`. */
    realm?: string | undefined
    /** Whether the endpoint takes credentials in `Payment-Authorization`, beside an access token. */
    requiresAuth?: boolean | undefined
  } = {},
) {
  const credentials: boolean[] = []
  const requests: Request[] = []
  const payment = Mppx.create({
    methods: [
      tempo.charge({
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        getClient: () =>
          createClient({
            transport: http('http://127.0.0.1:9', { retryCount: 0 }),
          }),
        recipient: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
        ),
        store: MppxStore.memory(),
      }),
    ],
    realm: options.realm ?? 'mpp.test',
    ...(options.requiresAuth ? { requiresAuth: true } : {}),
    secretKey: crypto.randomUUID(),
  })
  async function handle(request: Request) {
    credentials.push(request.headers.has('authorization'))
    requests.push(request)
    await options.hold
    const result = await payment.tempo.charge({
      amount: options.amount ?? '0',
      ...(options.description ? { description: options.description } : {}),
    })(request)
    if (result.status === 402) return result.challenge
    return result.withReceipt(new Response('paid'))
  }
  return {
    credentials,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      handle(new Request(input, init))) as typeof globalThis.fetch,
    requests,
  }
}

/**
 * Returns a WebSocket endpoint of a paid stream on an open channel of `accessKey`, with a deposit
 * of 10000000 and no voucher, and a `channelStore` that holds the channel. It challenges each HTTP
 * request, records each text frame and each close code of the client, and sends frames on demand.
 */
async function stream(accessKey: NonNullable<Session.Session['accessKey']>) {
  const chainId = 42431
  const escrow = Tip1034.Precompile.Protocol.tip20ChannelEscrow
  const token = '0x20c0000000000000000000000000000000000000'
  const descriptor = {
    authorizedSigner: Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: accessKey.privateKey! }),
    ),
    expiringNonceHash: Bytes.toHex(Bytes.random(32)),
    operator: '0x0000000000000000000000000000000000000000',
    payee: '0x00000000000000000000000000000000000000aa',
    payer: accessKey.account,
    salt: Bytes.toHex(Bytes.random(32)),
    token,
  } as const
  const channelId = Tip1034.Precompile.Channel.computeId({
    ...descriptor,
    chainId,
    escrow,
  })
  const challenge = Challenge.fromMethod(Methods.session, {
    id: 'stream',
    realm: 'mpp.test',
    request: {
      amount: '1',
      chainId,
      currency: token,
      decimals: 6,
      recipient: descriptor.payee,
      sessionProtocol: 'v2',
      unitType: 'chunk',
    },
  })
  const closes: number[] = []
  const frames: string[] = []
  const sockets: Stream.Duplex[] = []
  // A server sends each frame unmasked.
  const send = (text: string) => {
    const payload = Buffer.from(text)
    const header =
      payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff])
    for (const socket of sockets) socket.write(Buffer.concat([header, payload]))
  }

  const api = Http.createServer((_, response) => {
    response
      .writeHead(402, { 'WWW-Authenticate': Challenge.serialize(challenge) })
      .end()
  })
  api.on('upgrade', (request, socket) => {
    sockets.push(socket)
    const accept = Crypto.createHash('sha1')
      .update(
        `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nUpgrade: websocket\r\n\r\n`,
    )
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      // A client masks each frame. Its frames here hold less than 64 KiB.
      while (buffer.length >= 2) {
        const short = buffer[1]! & 0x7f
        // A frame of 126 bytes or more holds its length in the 2 bytes after the first 2.
        if (short === 126 && buffer.length < 4) return
        const offset = short === 126 ? 4 : 2
        const length = short === 126 ? buffer.readUInt16BE(2) : short
        if (buffer.length < offset + 4 + length) return
        const mask = buffer.subarray(offset, offset + 4)
        const payload = Buffer.from(
          buffer
            .subarray(offset + 4, offset + 4 + length)
            .map((byte, index) => byte ^ mask[index % 4]!),
        )
        const opcode = buffer[0]! & 0x0f
        buffer = buffer.subarray(offset + 4 + length)
        if (opcode === 1) frames.push(payload.toString())
        if (opcode === 8) {
          closes.push(payload.readUInt16BE(0))
          socket.end(Buffer.from([0x88, 0]))
        }
      }
    })
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise<void>((resolve) => api.close(() => resolve()))
  })
  const { port } = api.address() as Net.AddressInfo
  const url = `http://127.0.0.1:${port}`

  const channelStore = Tip1034.Client.createChannelStore()
  await channelStore.set({
    chainId,
    channelId,
    cumulativeAmount: 0n,
    deposit: 10_000_000n,
    descriptor,
    escrow,
    opened: true,
    origin: url,
  })
  const { Protocol } = Tip1034.Precompile
  return {
    channelStore,
    closes,
    frames,
    needVoucher: (amounts: { accepted: string; required: string }) =>
      send(
        Protocol.formatNeedVoucherMessage({
          acceptedCumulative: amounts.accepted,
          channelId,
          deposit: '10000000',
          requiredCumulative: amounts.required,
        }),
      ),
    receipt: (acceptedCumulative: string) =>
      send(
        Protocol.formatReceiptMessage(
          Protocol.createSessionReceipt({
            acceptedCumulative: BigInt(acceptedCumulative),
            challengeId: challenge.id,
            channelId,
            spent: 0n,
          }),
        ),
      ),
    url,
  }
}

/**
 * Returns a channel store that holds an open channel of `accessKey` to `https://mpp.test`, with a
 * deposit of 10, and the session challenge of the endpoint, which charges 1 for each unit. `next`
 * is a challenge of the same request with another ID, as the endpoint issues for a later request.
 */
async function channel(accessKey: NonNullable<Session.Session['accessKey']>) {
  const chainId = 42431
  const escrow = Tip1034.Precompile.Protocol.tip20ChannelEscrow
  const token = '0x20c0000000000000000000000000000000000000'
  const descriptor = {
    authorizedSigner: Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: accessKey.privateKey! }),
    ),
    expiringNonceHash: Bytes.toHex(Bytes.random(32)),
    operator: '0x0000000000000000000000000000000000000000',
    payee: '0x00000000000000000000000000000000000000aa',
    payer: accessKey.account,
    salt: Bytes.toHex(Bytes.random(32)),
    token,
  } as const
  const channelId = Tip1034.Precompile.Channel.computeId({
    ...descriptor,
    chainId,
    escrow,
  })
  const channelStore = Tip1034.Client.createChannelStore()
  await channelStore.set({
    chainId,
    channelId,
    cumulativeAmount: 0n,
    deposit: 10_000_000n,
    descriptor,
    escrow,
    opened: true,
    origin: 'https://mpp.test',
  })
  const request = {
    amount: '1',
    chainId,
    currency: token,
    decimals: 6,
    recipient: descriptor.payee,
    sessionProtocol: 'v2',
    unitType: 'request',
  } as const
  const challenge = Challenge.fromMethod(Methods.session, {
    id: 'channel',
    realm: 'mpp.test',
    request,
  })
  const next = Challenge.fromMethod(Methods.session, {
    id: 'next',
    realm: 'mpp.test',
    request,
  })
  return { challenge, channelId, channelStore, next }
}

/**
 * Runs `steps` after the setup of two tabs, or a tab and a worker, of `kind` on the origin's store,
 * which has no `connect`, as IndexedDB. Returns the value that the steps pass to `finish`. A page
 * runs in a browser without `BroadcastChannel`, so no message tells it of another tab's change.
 *
 * `first` and `second` are the instances. `open` starts an SSE stream of `manager`, the session
 * manager of `second`, and its first read. `needVoucher` requests a voucher on the stream. Each
 * `gate` holds one later read of the stored session, in their order, until its release.
 */
async function tabs(kind: 'page' | 'worker', steps: readonly string[]) {
  const output = await Esbuild.build({
    bundle: true,
    format: 'esm',
    logLevel: 'silent',
    platform: 'node',
    stdin: {
      contents: [
        "import { Challenge, Credential } from 'mppx'",
        "import { Methods, Session as Tip1034 } from 'mppx/tempo'",
        "import { Address, Secp256k1 } from 'ox'",
        "import { http } from 'viem'",
        "import * as Accounts from '../Accounts.ts'",
        "import * as Plugin from '../Plugin.ts'",
        "import { viem } from '../plugins/viem.ts'",
        "import * as Store from '../Store.ts'",
        "import { mpp } from './index.ts'",
        `const kind = ${JSON.stringify(kind)}`,
        `const held = ${JSON.stringify(session({ expiry: 3600 }))}`,
        "if (kind === 'page') {",
        '  delete globalThis.BroadcastChannel',
        "  globalThis.document = { cookie: '' }",
        '} else globalThis.WorkerGlobalScope = class {}',
        "globalThis.location = new URL('https://app.example.com/')",
        'const { Channel, Protocol } = Tip1034.Precompile',
        'const chainId = 42431',
        'const escrow = Protocol.tip20ChannelEscrow',
        "const descriptor = { authorizedSigner: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: held.accessKey.privateKey })), expiringNonceHash: '0x' + '11'.repeat(32), operator: '0x0000000000000000000000000000000000000000', payee: '0x00000000000000000000000000000000000000aa', payer: held.accessKey.account, salt: '0x' + '22'.repeat(32), token: '0x20c0000000000000000000000000000000000000' }",
        'const channelId = Channel.computeId({ ...descriptor, chainId, escrow })',
        'const channelStore = Tip1034.Client.createChannelStore()',
        "await channelStore.set({ chainId, channelId, cumulativeAmount: 0n, deposit: 10_000_000n, descriptor, escrow, opened: true, origin: 'https://mpp.test' })",
        "const challenge = Challenge.fromMethod(Methods.session, { id: 'stream', realm: 'mpp.test', request: { amount: '1', chainId, currency: descriptor.token, decimals: 6, recipient: descriptor.payee, sessionProtocol: 'v2', unitType: 'chunk' } })",
        '// The endpoint records the action of each credential, and streams what the program writes.',
        'const actions = []',
        'const body = Promise.withResolvers()',
        'const fetch = async (input, init) => {',
        '  const request = new Request(input, init)',
        "  if (!request.headers.has('authorization'))",
        "    return new Response(null, { headers: { 'WWW-Authenticate': Challenge.serialize(challenge) }, status: 402 })",
        '  actions.push(Credential.fromRequest(request).payload.action)',
        "  if (request.method === 'POST') return new Response(null)",
        "  return new Response(new ReadableStream({ start: (controller) => body.resolve(controller) }), { headers: { 'Content-Type': 'text/event-stream' } })",
        '}',
        'const needVoucher = (controller, requiredCumulative) =>',
        "  controller.enqueue(new TextEncoder().encode(Protocol.formatNeedVoucherEvent({ acceptedCumulative: '1000000', channelId, deposit: '10000000', requiredCumulative })))",
        'const name = \'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]\'',
        'const memory = Store.memory()',
        'const reads = []',
        'const gates = []',
        'const gate = () => {',
        '  const value = { release: Promise.withResolvers(), started: Promise.withResolvers() }',
        '  gates.push(value)',
        '  return value',
        '}',
        'const store = Store.from({',
        '  async getItem(key) {',
        '    if (key !== name) return memory.getItem(key)',
        '    reads.push(key)',
        '    const next = gates.shift()',
        '    next?.started.resolve()',
        '    await next?.release.promise',
        '    return memory.getItem(key)',
        '  },',
        '  removeItem: (key) => memory.removeItem(key),',
        '  setItem: (key, value) => memory.setItem(key, value),',
        '})',
        'const save = (session) => store.setItem(name, { state: { session }, version: 0 })',
        'await save(held)',
        '// The users whose sign-in ran the hooks of the plugins.',
        'const signIns = []',
        'const create = async () => {',
        '  const accounts = Accounts.create({',
        '    chain: chainId,',
        "    clientId: 'https://app.example.com',",
        '    fetch: async () => new Response(null, { status: 200 }),',
        '    plugins: [',
        "      viem({ transport: http('http://127.0.0.1:9') }),",
        '      mpp({ fetch }),',
        "      Plugin.from({ actions: () => ({}), hooks: { afterSignIn: (_, session) => void signIns.push(session.user.id) }, id: 'hooks' }),",
        '    ],',
        '    store,',
        "    url: 'http://127.0.0.1:9',",
        '  })',
        '  await accounts.session.get()',
        '  return accounts',
        '}',
        'const first = await create()',
        'const second = await create()',
        'const manager = second.mpp.session({ channelStore })',
        'const open = async (init) => {',
        "  const stream = await manager.sse('https://mpp.test/stream', init)",
        '  const next = stream[Symbol.asyncIterator]().next().then(() => null, (error) => error.name)',
        '  return { controller: await body.promise, next }',
        '}',
        'const finish = (value) => {',
        '  process.stdout.write(JSON.stringify(value))',
        '  process.exit(0)',
        '}',
        ...steps,
      ].join('\n'),
      loader: 'ts',
      resolveDir: import.meta.dirname,
    },
    write: false,
  })
  const result = ChildProcess.spawnSync(
    process.execPath,
    ['--input-type=module'],
    { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
  )
  if (result.status !== 0)
    throw new Error(result.stderr || `The program ended with ${result.signal}.`)
  return JSON.parse(result.stdout) as unknown
}

/** Returns a transport of a node that answers only the fill of each charge's transaction. */
function fill() {
  return custom(
    {
      // oxlint-disable-next-line typescript/require-await
      async request(request: { method: string; params?: unknown }) {
        if (request.method === 'eth_chainId') return '0xa5bf'
        if (request.method !== 'eth_fillTransaction')
          throw new Error(`The node does not answer ${request.method}.`)
        const [tx] = request.params as [Record<string, unknown>]
        return {
          tx: {
            ...tx,
            gas: '0x30d40',
            maxFeePerGas: '0x3b9aca00',
            maxPriorityFeePerGas: '0x3b9aca00',
            nonce: '0x0',
          },
        }
      },
    },
    { retryCount: 0 },
  )
}

/**
 * Returns an endpoint that challenges each request for a proof and refuses each credential, and the
 * transport of a node whose keychain holds each access key, revoked or not. `methods` records each
 * request to the node.
 */
function keychain(options: {
  /** Whether the keychain holds each access key revoked. */
  revoked: boolean
}) {
  const methods: string[] = []
  const challenge = Challenge.fromMethod(Methods.charge, {
    id: 'proof',
    realm: 'mpp.test',
    request: {
      amount: '0',
      chainId: 42431,
      currency: '0x20c0000000000000000000000000000000000000',
      decimals: 6,
      recipient: '0x00000000000000000000000000000000000000aa',
    },
  })
  const transport = custom({
    request(args: { method: string; params: readonly { data: Hex.Hex }[] }) {
      methods.push(args.method)
      const { args: parameters } = decodeFunctionData({
        abi: Abis.accountKeychain,
        data: args.params[0]!.data,
      }) as { args: readonly Address.Address[] }
      return Promise.resolve(
        encodeFunctionResult({
          abi: Abis.accountKeychain,
          functionName: 'getKey',
          result: {
            enforceLimits: false,
            expiry: options.revoked ? 0n : 4_000_000_000n,
            isRevoked: options.revoked,
            keyId: options.revoked ? zeroAddress : parameters[1]!,
            signatureType: 0,
          },
        }),
      )
    },
  })
  const fetch: typeof globalThis.fetch = () =>
    Promise.resolve(
      new Response('refused', {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      }),
    )
  return { fetch, methods, transport }
}

/**
 * Returns an endpoint that challenges each request with a charge of ID `same`, at the amount of
 * `options.amounts` for the number of credentials so far. It answers the credential of the last
 * amount with success. `amounts` records the amount of each credential's challenge, and
 * `options.paid` runs at each credential.
 */
function repriced(options: {
  /** The amount of each challenge, in units of its token. */
  amounts: readonly string[]
  paid?: (() => void) | undefined
}) {
  const amounts: string[] = []
  const nonces = new Set<bigint>()
  const challenge = (amount: string) =>
    Challenge.fromMethod(Methods.charge, {
      id: 'same',
      realm: 'mpp.test',
      request: {
        amount,
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
  // oxlint-disable-next-line typescript/require-await
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const header = new Request(input, init).headers.get('authorization')
    if (header) {
      const credential = Credential.deserialize<{
        signature: TxEnvelopeTempo.Serialized
      }>(header)
      const transaction = TxEnvelopeTempo.deserialize(
        credential.payload.signature,
      )
      nonces.add(transaction.nonce ?? 0n)
      amounts.push(String(credential.challenge.request.amount))
      options.paid?.()
    }
    const amount = options.amounts[amounts.length]
    if (amount === undefined) return new Response('paid')
    return new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(challenge(amount)) },
      status: 402,
    })
  }) as typeof globalThis.fetch
  return { amounts, fetch, nonces }
}

/**
 * Returns a plugin whose `commit` commits a session, as the `viem` plugin's limit renewal does, and whose
 * `get` returns the session that the instance holds.
 */
function renew() {
  return Plugin.from({
    actions: (context) => ({
      commit: (value: Session.Any) => context.session.change().commit(value),
      get: () => context.session.get(),
    }),
    id: 'renew',
  })
}

/** The store entry of the instance's session. */
const name =
  'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]'

/** Returns a session whose access key expires `expiry` seconds from now, with a signed key authorization. */
function session(options: {
  /** The chain of the access key. Defaults to `42431`. */
  chainId?: number | undefined
  expiry: number
  /** The token limits of the access key. Absent, the access key spends any token. */
  limits?: KeyAuthorization.KeyAuthorization['limits']
  owner?: Hex.Hex | undefined
  /** The calls that the access key may make. Absent, the access key makes any call. */
  scopes?: KeyAuthorization.KeyAuthorization['scopes']
}) {
  const chainId = options.chainId ?? 42431
  const owner = options.owner ?? Secp256k1.randomPrivateKey()
  const privateKey = Secp256k1.randomPrivateKey()
  const authorization = KeyAuthorization.from({
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    chainId: BigInt(chainId),
    expiry: Math.floor(Date.now() / 1000) + options.expiry,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.scopes ? { scopes: options.scopes } : {}),
    type: 'secp256k1',
  })
  const signature = Secp256k1.sign({
    payload: KeyAuthorization.getSignPayload(authorization),
    privateKey: owner,
  })
  return Session.from({
    accessKey: {
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      chainId,
      keyAuthorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      privateKey,
    },
    accessToken: 'access-token',
    expiresAt: Date.now() + 60 * 60 * 1000,
    user: { email: 'user@example.com', id: 'user_1' },
  })
}

/**
 * Returns an HTTP API that challenges each unpaid request for a charge, and accepts each credential.
 * `requests` records whether each request carries a credential, and the `jti` of its access token and
 * its ID token.
 */
async function identityApi(
  options: {
    /** The amount of the charge, in the units of its token. Defaults to `'0'`, a proof. */
    amount?: string | undefined
    /** Whether the API serves each request without a charge. Defaults to `false`. */
    free?: boolean | undefined
    /** Runs before the challenge of each unpaid request. */
    unpaid?: (() => Promise<void>) | undefined
  } = {},
) {
  const { amount, free = false, unpaid } = options
  const requests: string[] = []
  const api = Http.createServer((request, response) => {
    void (async () => {
      const paid = [
        'payment-authorization',
        'payment-signature',
        'x-payment',
      ].some((header) => request.headers[header] !== undefined)
      requests.push(
        [
          paid ? 'paid' : 'unpaid',
          `access token: ${tokenId(request.headers.authorization?.split(' ')[1])}`,
          `ID token: ${tokenId(request.headers['tempo-id-token'])}`,
        ].join(', '),
      )
      if (paid || free) return response.end('content')
      await unpaid?.()
      const challenge = await payment.fetch(`${origin}${request.url}`)
      response.writeHead(
        challenge.status,
        Object.fromEntries(challenge.headers),
      )
      response.end()
    })()
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () => new Promise<void>((resolve) => api.close(() => resolve())),
  )
  const origin = `http://127.0.0.1:${(api.address() as Net.AddressInfo).port}`
  const payment = server({ amount, realm: '127.0.0.1', requiresAuth: true })
  return { origin, requests }
}

/** Returns the `jti` of a token, or `undefined` without a token. */
function tokenId(token: string | string[] | undefined) {
  if (typeof token !== 'string') return undefined
  const claims = JSON.parse(Base64.toString(token.split('.')[1] ?? '')) as {
    jti: string
  }
  return claims.jti
}

/** Returns a session of `user_1` whose access token names `resource`, and whose tokens hold `id`. */
function resourceSession(options: {
  /** The `jti` of the access token and the ID token. */
  id: string
  /** The token limits of the access key. Absent, the access key spends any token. */
  limits?: KeyAuthorization.KeyAuthorization['limits']
  owner: Hex.Hex
  /** The resource of the access token. Defaults to `https://api.example/mcp`. */
  resource?: string | undefined
}) {
  const { id, limits, owner, resource = 'https://api.example/mcp' } = options
  const exp = Math.floor(Date.now() / 1000) + 3600
  const jwt = (claims: object) =>
    [{ alg: 'RS256' }, { ...claims, exp, jti: id, sub: 'user_1' }]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
  return Session.from({
    ...session({ expiry: 3600, limits, owner }),
    accessToken: jwt({ aud: [resource] }),
    idToken: jwt({ aud: 'https://app.example.com' }),
    receivedAt: Date.now(),
  })
}

/** Returns an MCP tool's charge of 0.01 on a chain, or on no named chain. */
function offer(chainId?: number) {
  return Challenge.fromMethod(Methods.charge, {
    id: 'charge',
    realm: 'mcp.test',
    request: {
      amount: '0.01',
      ...(chainId !== undefined ? { chainId } : {}),
      currency: '0x20c0000000000000000000000000000000000000',
      decimals: 6,
      recipient: '0x00000000000000000000000000000000000000aa',
    },
  })
}

/**
 * Returns the outcome of an MCP tool call whose charge of 3 lands in block 1 and reverts, beside a
 * concurrent charge of 3 of the access key's limit of 5, and the requests of the node and the tool.
 * With the failure `response`, one `fetch` of an endpoint replaces the tool call.
 */
async function collision(options: {
  /** Aborts at the receipt read, which the node then never answers. */
  controller?: AbortController | undefined
  /** The challenge text that the credential echoes. */
  description?: string | undefined
  /**
   * How the tool answers the paid call. A `charge` is an expired second one, and a `response` is
   * the status 500 of an endpoint.
   */
  failure: 'charge' | 'error' | 'response' | 'result'
  /** Whether the concurrent charge lands after block 1, so another reason reverts the charge. */
  later?: boolean | undefined
  mode?: 'pull' | 'push' | undefined
}) {
  const token = '0x20c0000000000000000000000000000000000000'
  const fixed = session({
    expiry: 3600,
    limits: [{ limit: 5_000_000n, token }],
  })
  const accessKey = fixed.accessKey!.keyAuthorization.keyId as Address.Address
  const requests: string[] = []
  const receipt = (transactionHash: string) => ({
    blockHash: `0x${'11'.repeat(32)}`,
    blockNumber: '0x1',
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: fixed.accessKey!.account,
    gasUsed: '0x1',
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x0',
    to: token,
    transactionHash,
    transactionIndex: '0x0',
    type: '0x76',
  })
  const transport = custom(
    {
      // oxlint-disable-next-line typescript/require-await
      async request(args: { method: string; params?: unknown }) {
        const [first, block] = (args.params ?? []) as [
          Record<string, unknown>,
          string | undefined,
        ]
        if (args.method === 'eth_chainId') return '0xa5bf'
        if (args.method === 'eth_fillTransaction') {
          requests.push('fill')
          return {
            tx: {
              ...first,
              chainId: '0xa5bf',
              gas: '0x30d40',
              maxFeePerGas: '0x4a817c800',
              maxPriorityFeePerGas: '0x1',
              type: '0x76',
            },
          }
        }
        if (args.method === 'eth_sendRawTransactionSync') {
          requests.push('send')
          return receipt(Hash.keccak256(first as unknown as Hex.Hex))
        }
        if (args.method === 'eth_getTransactionReceipt') {
          requests.push('receipt')
          if (options.controller) {
            options.controller.abort(new Error('The user left the page.'))
            return new Promise(() => undefined)
          }
          return receipt(first as unknown as string)
        }
        if (args.method !== 'eth_call')
          throw new Error(`The node does not answer ${args.method}.`)
        const { functionName } = decodeFunctionData({
          abi: Abis.accountKeychain,
          data: first.data as Hex.Hex,
        })
        requests.push(functionName)
        if (functionName === 'getKey')
          return encodeFunctionResult({
            abi: Abis.accountKeychain,
            functionName,
            result: {
              enforceLimits: true,
              expiry: BigInt(fixed.accessKey!.keyAuthorization.expiry!),
              isRevoked: false,
              keyId: accessKey,
              signatureType: 0,
            },
          })
        // The concurrent charge spent 3 of the limit of 5.
        const covers = options.later && block === '0x1'
        return encodeFunctionResult({
          abi: Abis.accountKeychain,
          functionName: 'getRemainingLimitWithPeriod',
          result: [covers ? 5_000_000n : 2_000_000n, 0n],
        })
      },
    },
    { retryCount: 0 },
  )
  // The tool answers a call without a credential with a charge of 3, and a paid call with the
  // failure of its broadcast. The MCP SDK's server answers it as a result, and another server
  // as an error.
  const charge = (expires?: string) =>
    Object.assign(new Error('Payment Required'), {
      code: -32042,
      data: {
        challenges: [
          Challenge.fromMethod(Methods.charge, {
            ...(options.description
              ? { description: options.description }
              : {}),
            ...(expires !== undefined ? { expires } : {}),
            id: 'charge',
            realm: 'mcp.test',
            request: {
              amount: '3',
              chainId: 42431,
              currency: token,
              decimals: 6,
              recipient: '0x00000000000000000000000000000000000000aa',
            },
          }),
        ],
      },
    })
  const client = {
    callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
      if (params._meta?.['org.paymentauth/credential'] === undefined)
        return Promise.reject(charge())
      requests.push('paid call')
      if (options.failure === 'charge')
        return Promise.reject(charge('2020-01-01T00:00:00Z'))
      const text = 'An internal payment error occurred.'
      if (options.failure === 'error')
        return Promise.reject(Object.assign(new Error(text), { code: -32603 }))
      return Promise.resolve({
        content: [{ text, type: 'text' as const }],
        isError: true,
      })
    },
  }

  // oxlint-disable-next-line typescript/require-await
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new Request(input, init).headers.has('authorization')) {
      requests.push('paid call')
      return new Response(null, { status: 500 })
    }
    const [challenge] = charge().data.challenges
    return new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(challenge!) },
      status: 402,
    })
  }) as typeof globalThis.fetch
  const payer = instance({ fetch, transport }).mpp({
    session: fixed,
    ...(options.mode ? { mode: options.mode } : {}),
  })
  if (options.failure === 'response') {
    const error = await payer
      .fetch(
        'http://mpp.test/fortune',
        options.controller ? { signal: options.controller.signal } : undefined,
      )
      .catch((error: unknown) => error)
    return { error, requests }
  }

  const error = await payer
    .mcp(client)
    .callTool(
      { arguments: {}, name: 'fortune' },
      undefined,
      options.controller ? { signal: options.controller.signal } : undefined,
    )
    .catch((error: unknown) => error)
  return { error, requests }
}

/**
 * Runs one `fetch` of an access key that the chain does not hold, against an endpoint that answers
 * 500 to its first credential. The chain registers the access key through the first credential's
 * transaction, or with `options.other` through another transaction before it, which refuses the
 * first credential's. The node finds no receipt of any transaction. Its log read takes the range
 * that the request names, up to its latest block where the request names none. With `options.tool`,
 * one call of an MCP tool of the endpoint replaces the `fetch`.
 */
async function registration(options: {
  /** Whether the next `fetch` starts beside the first one, and waits for its turn. */
  concurrent?: boolean | undefined
  /**
   * What happens during the log read: an abort of the call, after which the node never answers,
   * or a sign-in of another user on the store of the payer's instance. With `'registration'`, the
   * call aborts during the first registration read after its credential, which the node never
   * answers, and the node answers each later read.
   */
  during?: 'abort' | 'registration' | 'sign-in' | undefined
  /**
   * Whether the call aborts once the endpoint receives its first credential, whose answer follows
   * the rejection. The endpoint answers 500 to a `fetch`, and a tool call with a receipt.
   */
  late?: boolean | undefined
  /** Whether the height read reaches a node behind the block of the registration. */
  lag?: boolean | undefined
  /** Whether the access key holds a limit of the token. Defaults to `true`. */
  limited?: boolean | undefined
  /** Whether the first paid request rejects, as for a lost connection, in place of a status 500. */
  lost?: boolean | undefined
  /** Whether each registration log names a number as its transaction hash. */
  malformed?: boolean | undefined
  /** Whether the payer sends another `fetch` once the first one settled. */
  next?: boolean | undefined
  other: boolean
  /** Whether the `_meta` of the tool call holds a credential of the app. */
  own?: boolean | undefined
  /** The reason of the abort. Defaults to an `Error`. */
  reason?: unknown
  /** Whether the node answers no `eth_call` after the abort. */
  stall?: boolean | undefined
  /** How the MCP tool answers a failure of the endpoint. Absent, the payer sends a `fetch`. */
  tool?: 'error' | 'result' | undefined
}) {
  const token = '0x20c0000000000000000000000000000000000000'
  const owner = Secp256k1.randomPrivateKey()
  const fixed = session({
    expiry: 3600,
    ...(options.limited === false
      ? {}
      : { limits: [{ limit: 5_000_000n, token }] }),
    owner,
  })
  const account = fixed.accessKey!.account
  const accessKey = fixed.accessKey!.keyAuthorization.keyId as Address.Address
  // The hashes of the transactions that registered the access key.
  const registrations: Hex.Hex[] = options.other ? [`0x${'22'.repeat(32)}`] : []
  // The latest block of the log read's node, and the block of each registration, which lands just
  // below it.
  const head = 0x2000n
  // The range of each log read.
  const ranges: {
    fromBlock?: string | undefined
    toBlock?: string | undefined
  }[] = []
  const controller = new AbortController()
  // Processes share the store, without messages between them.
  const store = Store.from({ ...Store.memory(), local: false })
  if (options.during === 'sign-in')
    await store.setItem(name, { state: { session: fixed }, version: 0 })
  const transport = custom(
    {
      async request(args: { method: string; params?: unknown }) {
        const [first] = (args.params ?? []) as [Record<string, unknown>]
        if (args.method === 'eth_chainId') return '0xa5bf'
        if (args.method === 'eth_blockNumber')
          return `0x${(options.lag ? head - 2n : head).toString(16)}`
        if (args.method === 'eth_fillTransaction')
          return {
            tx: {
              ...first,
              chainId: '0xa5bf',
              gas: '0x30d40',
              maxFeePerGas: '0x4a817c800',
              maxPriorityFeePerGas: '0x1',
              type: '0x76',
            },
          }
        if (args.method === 'eth_call') {
          if (options.stall && controller.signal.aborted)
            return new Promise(() => undefined)
          if (
            options.during === 'registration' &&
            credentials.length === 1 &&
            !controller.signal.aborted
          ) {
            controller.abort(new Error('The user left the page.'))
            return new Promise(() => undefined)
          }
          const held = registrations.length > 0
          return encodeFunctionResult({
            abi: Abis.accountKeychain,
            functionName: 'getKey',
            result: {
              enforceLimits: held,
              expiry: held ? BigInt(Math.floor(Date.now() / 1000) + 3600) : 0n,
              isRevoked: false,
              keyId: held ? accessKey : zeroAddress,
              signatureType: 0,
            },
          })
        }
        // The node is behind the one of the registration read, so it holds no receipt.
        if (args.method === 'eth_getTransactionReceipt') return null
        if (args.method === 'eth_getLogs') {
          const { fromBlock, toBlock } = first as {
            fromBlock?: Hex.Hex | undefined
            toBlock?: Hex.Hex | undefined
          }
          ranges.push({ fromBlock, toBlock })
          if (options.during === 'abort') {
            controller.abort(new Error('The user left the page.'))
            return new Promise(() => undefined)
          }
          if (options.during === 'sign-in')
            await store.setItem(name, {
              state: { session: session({ expiry: 3600 }) },
              version: 0,
            })
          // The node caps a log read at 1,000 blocks, as many providers do.
          if (BigInt(toBlock ?? head) - BigInt(fromBlock ?? 0) + 1n > 1_000n)
            throw new Error('The range exceeds 1,000 blocks.')
          const block = head - 1n
          if (block < BigInt(fromBlock ?? 0) || block > BigInt(toBlock ?? head))
            return []
          return registrations.map((transactionHash, index) => ({
            address: Addresses.accountKeychain,
            blockHash: `0x${'11'.repeat(32)}`,
            blockNumber: `0x${block.toString(16)}`,
            data: encodeAbiParameters(
              [{ type: 'uint8' }, { type: 'uint64' }],
              [0, BigInt(Math.floor(Date.now() / 1000) + 3600)],
            ),
            logIndex: `0x${index.toString(16)}`,
            removed: false,
            topics: encodeEventTopics({
              abi: Abis.accountKeychain,
              args: { account, publicKey: accessKey },
              eventName: 'KeyAuthorized',
            }),
            transactionHash: options.malformed ? 1 : transactionHash,
            transactionIndex: '0x0',
          }))
        }
        throw new Error(`The node does not answer ${args.method}.`)
      },
    },
    { retryCount: 0 },
  )
  const payment = Mppx.create({
    methods: [
      tempo.charge({
        chainId: 42431,
        currency: token,
        recipient: '0x00000000000000000000000000000000000000aa',
        store: MppxStore.memory(),
      }),
    ],
    realm: 'mpp.test',
    secretKey: crypto.randomUUID(),
  })
  // Whether the transaction of each credential that the endpoint received attaches the key authorization.
  const credentials: boolean[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const header = request.headers.get('authorization')
    if (!header) {
      const result = await payment.tempo.charge({ amount: '1' })(request)
      if (result.status !== 402) throw new Error('Expected a challenge.')
      return result.challenge
    }
    const signed = Credential.deserialize<{ signature: Hex.Hex }>(header)
      .payload.signature as TxEnvelopeTempo.Serialized
    const authorizes = !!TxEnvelopeTempo.deserialize(signed).keyAuthorization
    credentials.push(authorizes)
    // The chain refuses a key authorization of an access key that it holds.
    if (authorizes && registrations.length === 0)
      registrations.push(Hash.keccak256(signed))
    if (credentials.length === 1 && options.lost)
      throw new TypeError('fetch failed')
    if (credentials.length === 1 && options.late) {
      controller.abort(
        'reason' in options
          ? options.reason
          : new Error('The user left the page.'),
      )
      await new Promise((resolve) => setImmediate(resolve))
      if (options.tool) return new Response('paid')
    }
    if (credentials.length === 1)
      return new Response('The handler failed.', { status: 500 })
    return new Response('paid')
  }) as typeof globalThis.fetch
  const accounts = Accounts.create({
    chain: 42431,
    clientId: 'https://app.example.com',
    plugins: [viem({ transport }), mpp({ fetch })],
    store,
    url: 'http://127.0.0.1:9',
  })

  // Resolves once the tool answers its first paid call.
  const answered = Promise.withResolvers<void>()
  // Whether each call that the tool received holds a credential of the payer.
  const calls: ('paid' | 'unpaid')[] = []
  const payer = accounts.mpp(
    options.during === 'sign-in' ? {} : { session: fixed },
  )
  if (options.tool) {
    // The tool relays each call to the endpoint, with the credential of `_meta` in its header.
    const client = {
      async callTool(params: { _meta?: Record<string, unknown> | undefined }) {
        const credential = params._meta?.['org.paymentauth/credential'] as
          | Credential.Credential
          | undefined
        // The server takes no credential of the app, so it charges the call.
        const paid = !!credential && credential.challenge.id !== 'own'
        calls.push(paid ? 'paid' : 'unpaid')
        const response = await fetch('http://mpp.test/paid', {
          headers: paid
            ? { Authorization: Credential.serialize(credential) }
            : {},
        })
        if (response.status === 402)
          throw Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [Challenge.fromResponse(response)] },
          })
        const text = await response.text()
        if (!response.ok && options.tool === 'error')
          throw Object.assign(new Error(text), { code: -32603 })
        if (paid) answered.resolve()
        return {
          ...(paid && options.late
            ? {
                _meta: {
                  'org.paymentauth/receipt': {
                    challengeId: credential.challenge.id,
                    method: 'tempo',
                    reference: `0x${'33'.repeat(32)}`,
                    status: 'success',
                    timestamp: new Date().toISOString(),
                  },
                },
              }
            : {}),
          content: [{ text, type: 'text' as const }],
          isError: !response.ok,
        }
      },
    }
    const status = await payer
      .mcp(client)
      .callTool(
        {
          ...(options.own
            ? {
                _meta: {
                  'org.paymentauth/credential': { challenge: { id: 'own' } },
                },
              }
            : {}),
          arguments: {},
          name: 'fortune',
        },
        undefined,
        { signal: controller.signal },
      )
      .then(
        (result) => (result.isError ? 500 : 200),
        (error: { code?: number | undefined }) =>
          error.code === -32603 ? 500 : error,
      )
    if (options.next) {
      await answered.promise
      // The payer reads the answer after the tool returns it.
      await new Promise((resolve) => setImmediate(resolve))
      await payer.mcp(client).callTool({ arguments: {}, name: 'fortune' })
    }
    return { calls, credentials, ranges, status }
  }
  const first = payer
    .fetch('http://mpp.test/paid', { signal: controller.signal })
    .catch((error: unknown) => error)
  const beside = options.concurrent
    ? payer.fetch('http://mpp.test/paid')
    : undefined
  const response = await first
  const started = performance.now()
  const next = options.next
    ? await (beside ?? payer.fetch('http://mpp.test/paid')).then(
        (response) => ({
          duration: performance.now() - started,
          status: response.status,
        }),
      )
    : undefined

  return {
    credentials,
    ...(next ? { next } : {}),
    ranges,
    status: response instanceof Response ? response.status : response,
  }
}
