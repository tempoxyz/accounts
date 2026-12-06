/**
 * Tests the lazy `mpp` plugin of {@link DefaultAccounts.create}. This file is the first to import
 * `accounts/mpp` in its worker, so its first load is still pending while the session changes.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { afterEach, describe, expect, test } from 'vite-plus/test'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as DefaultAccounts from './DefaultAccounts.js'

const servers: Http.Server[] = []

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise((resolve) => server.close(resolve))),
  )
})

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
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(request.url ?? '')
      response.end('ok')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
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
      callTool: (params: { name: string }) => {
        tools.push(params.name)
        return Promise.resolve({ content: [] })
      },
    }

    const fetched = accounts.fetch(`http://127.0.0.1:${port}/paid`).then(
      () => 'sent',
      (error: Error) => error.name,
    )
    const called = accounts
      .mpp()
      // biome-ignore lint/suspicious/noExplicitAny: a client that only records its calls.
      .mcp(client as any)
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
      requests,
      session: (await accounts.session.get())?.user?.id,
      tools,
    }).toMatchInlineSnapshot(`
      {
        "called": "Accounts.SignedOutError",
        "fetched": "Accounts.SignedOutError",
        "requests": [],
        "session": "user_2",
        "tools": [],
      }
    `)
  })
})
