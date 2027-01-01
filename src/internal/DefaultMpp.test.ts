/**
 * Tests the lazy `mpp` plugin of {@link DefaultAccounts.create}. This file is the first to import
 * `accounts/mpp` in its worker, so its first load is still pending while the session changes.
 * @module
 */
import { Redis as IORedis } from 'ioredis'
import { Challenge } from 'mppx'
import { Methods } from 'mppx/tempo'
import { Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { GenericContainer, Wait } from 'testcontainers'
import { Account } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as DefaultAccounts from './DefaultAccounts.js'

/** Returns a session of `id` whose access key spends any token on Tempo testnet. */
async function signedIn(id: string) {
  const owner = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
  const privateKey = Secp256k1.randomPrivateKey()
  const accessKey = Account.fromSecp256k1(privateKey, { access: owner })
  return Session.from({
    accessKey: {
      account: owner.address,
      chainId: 42431,
      keyAuthorization: KeyAuthorization.toRpc(
        await owner.signKeyAuthorization(accessKey, {
          chainId: 42431n,
          expiry: Math.floor(Date.now() / 1000) + 86_400,
        }),
      ),
      privateKey,
    },
    accessToken: 'access-token',
    expiresAt: Date.now() + 3_600_000,
    user: { email: `${id}@example.com`, id },
  })
}

describe('DefaultMpp', () => {
  test('sends no request of a fetch or MCP call that started before a sign-out and another sign-in during the first load', async () => {
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'example',
      plugins: [
        Plugin.from({
          actions: (context) => ({
            commit: (session: Session.Any) =>
              context.session.change().commit(session),
          }),
          id: 'test',
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    await accounts.test.commit(await signedIn('user_1'))
    const replacement = await signedIn('user_2')
    const tools: string[] = []
    const client = {
      callTool: (params: { name?: string | undefined }) => {
        tools.push(params.name ?? '')
        return Promise.resolve({ content: [] })
      },
    }

    // Nothing listens at the discard port, so a sent request rejects with a network error.
    const fetched = accounts.fetch('http://127.0.0.1:9/paid').then(
      () => 'sent',
      (error: Error) => error.name,
    )
    const called = accounts
      .mpp()
      .mcp(client)
      .callTool({ arguments: {}, name: 'paid' })
      .then(
        () => 'sent',
        (error: Error) => error.name,
      )
    await accounts.signOut().catch(() => undefined)
    await accounts.test.commit(replacement)

    expect({
      called: await called,
      fetched: await fetched,
      session: (await accounts.session.get())?.user?.id,
      tools,
    }).toMatchInlineSnapshot(`
      {
        "called": "Accounts.SignedOutError",
        "fetched": "Accounts.SignedOutError",
        "session": "user_2",
        "tools": [],
      }
    `)
  })

  test("signs the proof of an MCP tool for a realm of the caller's `trustedTempoProofRealms`", async () => {
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'example',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const challenge = Challenge.fromMethod(Methods.charge, {
      id: 'proof',
      realm: 'mcp.test',
      request: {
        amount: '0',
        chainId: 42431,
        currency: '0x20c0000000000000000000000000000000000000',
        decimals: 6,
        recipient: '0x00000000000000000000000000000000000000aa',
      },
    })
    const client = {
      callTool: (params: { _meta?: Record<string, unknown> | undefined }) => {
        if (params._meta?.['org.paymentauth/credential'])
          return Promise.resolve({
            content: [{ text: 'proven', type: 'text' as const }],
          })
        return Promise.reject(
          Object.assign(new Error('Payment Required'), {
            code: -32042,
            data: { challenges: [challenge] },
          }),
        )
      },
    }

    const result = await accounts
      .mpp({ session: await signedIn('user_1') })
      .mcp(client, { trustedTempoProofRealms: ['mcp.test'] })
      .callTool({ arguments: {}, name: 'whoami' })
      .then(
        (result) => result.content,
        (error: Error) => error.message,
      )

    expect(result).toMatchInlineSnapshot(`
      [
        {
          "text": "proven",
          "type": "text",
        },
      ]
    `)
  })

  test('sends a fetch with the signal that a getter of its `init` answers first', async () => {
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'example',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const signals = [
      new AbortController().signal,
      AbortSignal.abort(new Error('A later read stopped the payment.')),
    ]
    let reads = 0
    const session = await signedIn('user_1')

    // Nothing listens at the discard port, so a sent request rejects with a network error.
    const error = await accounts
      .mpp({ session })
      .fetch('http://127.0.0.1:9/paid', {
        get signal() {
          return signals[Math.min(reads++, 1)]!
        },
      })
      .catch((error: Error) => error)

    expect({ message: (error as Error).message, reads }).toMatchInlineSnapshot(`
      {
        "message": "fetch failed",
        "reads": 1,
      }
    `)
  })

  test('rejects a fetch and an MCP call with the reason of their abort while a stalled Redis holds the first session read', async () => {
    const container = await new GenericContainer('redis:7.4-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    const redis = new IORedis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
    })
    let answers = 0
    let reads = 0
    const accounts = DefaultAccounts.create({
      chain: 42431,
      clientId: 'example',
      store: Store.redis({
        sendCommand: async (args) => {
          reads++
          const answer = await redis.call(...(args as [string, ...string[]]))
          answers++
          return answer
        },
      }),
      url: 'http://127.0.0.1:9',
    })
    const tools: string[] = []
    const client = {
      callTool: (params: { name?: string | undefined }) => {
        tools.push(params.name ?? '')
        return Promise.resolve({ content: [] })
      },
    }
    // Redis answers no command for this time.
    await redis.call('CLIENT', 'PAUSE', '3000', 'ALL')
    const controller = new AbortController()
    const { signal } = controller
    const settled = (value: Promise<unknown>) =>
      value.then(
        () => ({ answers, result: 'sent' }),
        (error: Error) => ({ answers, result: error.message }),
      )

    const calls = Promise.all([
      settled(accounts.fetch('http://127.0.0.1:9/paid', { signal })),
      settled(
        accounts.fetch(new Request('http://127.0.0.1:9/paid', { signal })),
      ),
      settled(
        accounts
          .mpp()
          .mcp(client)
          .callTool({ arguments: {}, name: 'paid' }, undefined, { signal }),
      ),
    ])
    const waiting = accounts.fetch('http://127.0.0.1:9/paid').then(
      () => 'sent',
      (error: Error) => error.name,
    )
    await expect.poll(() => reads).toBeGreaterThan(0)
    controller.abort(new Error('The app stopped the payment.'))
    const [fetched, requested, called] = await calls
    const waited = await waiting
    redis.disconnect()
    await container.stop()

    // A call without an abort still waits for the read, and finds no session.
    expect({ called, fetched, requested, tools, waited })
      .toMatchInlineSnapshot(`
      {
        "called": {
          "answers": 0,
          "result": "The app stopped the payment.",
        },
        "fetched": {
          "answers": 0,
          "result": "The app stopped the payment.",
        },
        "requested": {
          "answers": 0,
          "result": "The app stopped the payment.",
        },
        "tools": [],
        "waited": "Accounts.SignedOutError",
      }
    `)
  }, 120_000)
})
