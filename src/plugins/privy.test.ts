/**
 * Runs the `privy` plugin against a scripted Tempo ID: a sign-out that overtakes `privy.signIn`
 * before its exchange, and a switch of the chain during the exchange.
 * @module
 */
import { Base64 } from 'ox'
import { describe, expect, expectTypeOf, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Store from '../Store.js'
import { privy } from './index.js'

const wallet = '0x00000000000000000000000000000000000000cc'

const idToken = `e30.${Base64.fromString(
  JSON.stringify({ email: 'user@example.com', sub: 'user_1' }),
  { pad: false, url: true },
)}.signature`

/** The response of an exchange without an access key, which lists the wallet's Tempo Account. */
const exchanged = {
  access_token: 'access-token',
  expires_in: 300,
  id_token: idToken,
  refresh_token: 'refresh-token',
  tempo: [
    {
      address: wallet,
      config: {
        owners: [{ owner: wallet, type: 'linked', weight: 1 }],
        salt: `0x${'0'.repeat(64)}`,
        threshold: 1,
        version: '0x1',
      },
      realm: { id: 'default', name: 'Tempo' },
    },
  ],
}

describe('privy.signIn', () => {
  test('takes no chain, since the exchange runs on the chain that the sign-in starts on', () => {
    expectTypeOf<privy.signIn.Parameters>().not.toHaveProperty('chainId')
  })

  test('sends no exchange after a sign-out that started first, and throws SupersededError', async () => {
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'tempo-cash',
      fetch: (input) => {
        requests.push(new URL(String(input)).pathname)
        return Promise.resolve(Response.json({}))
      },
      plugins: [privy()],
      store: Store.memory(),
      url: 'https://id.example.com',
    })

    // The sign-out empties the session after the sign-in starts, so it overtakes the sign-in.
    const signingOut = accounts.signOut()
    const error = await accounts.privy
      .signIn({ identityToken: idToken, skipUpgrade: true })
      .catch((error: unknown) => error)
    await signingOut

    expect({
      error,
      exchanges: requests.filter((path) => path === '/oauth2/token'),
    }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SupersededError: Another sign-in or a sign-out completed while this sign-in was pending. Sign in again.],
        "exchanges": [],
      }
    `)
  })

  test("returns the session that it commits, without the account of the exchange's chain, after a switch of the chain during the exchange", async () => {
    const chains: string[] = []
    // The app switches the chain while the exchange runs.
    let switchChain: (() => Promise<unknown>) | undefined
    const accounts = Accounts.create({
      chains: [4217, 42431],
      clientId: 'tempo-cash',
      fetch: async (input, init) => {
        const { pathname } = new URL(String(input))
        if (pathname !== '/oauth2/token') return Response.json({})
        chains.push(
          new URLSearchParams(String(init?.body)).get('chain_id') ?? '',
        )
        await switchChain?.()
        return Response.json(exchanged)
      },
      plugins: [privy()],
      store: Store.memory(),
      url: 'https://id.example.com',
    })
    switchChain = () => accounts.switchChain({ chainId: 42431 })

    const result = await accounts.privy.signIn({
      identityToken: idToken,
      skipUpgrade: true,
    })
    const session = await accounts.session.get()

    expect({
      chains,
      committed: session?.account?.address,
      returned: result.account?.address,
    }).toMatchInlineSnapshot(`
      {
        "chains": [
          "4217",
        ],
        "committed": undefined,
        "returned": undefined,
      }
    `)
  })
})
