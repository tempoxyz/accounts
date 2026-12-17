import { Address, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { http } from 'viem'
import { tempo, tempoModerato } from 'viem/tempo/chains'
import { describe, expect, test } from 'vite-plus/test'
import * as DefaultAccounts from '../internal/DefaultAccounts.js'
import { viem } from '../plugins/viem.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { TempoId } from './index.js'

describe('TempoId.create', () => {
  const chains = [tempo, tempoModerato] as const
  const transports = { [tempo.id]: http(), [tempoModerato.id]: http() }

  test('restores a saved session with no framework, follows chain switches, and emits disconnect at a sign-out', async () => {
    const { address, store } = await sessionStore()
    const tempoId = TempoId.create({
      chains,
      clientId: 'https://app.example.com',
      store,
      transports,
      url: 'http://127.0.0.1:9',
    })
    const events: TempoId.Event[] = []
    tempoId.subscribe((event) => events.push(event))

    const restored = await tempoId.restore()
    await tempoId.switchChain({ chainId: tempoModerato.id })
    const instance = await tempoId.getInstance()
    await instance.signOut().catch(() => undefined)

    expect({
      accounts: await tempoId.getAccounts(),
      events: events.map((event) =>
        'accounts' in event
          ? {
              ...event,
              accounts: event.accounts.map((entry) =>
                Address.isEqual(entry, address),
              ),
            }
          : event,
      ),
      restored: restored?.accounts[0] === address,
    }).toMatchInlineSnapshot(`
      {
        "accounts": [],
        "events": [
          {
            "accounts": [
              true,
            ],
            "type": "accountsChanged",
          },
          {
            "accounts": [
              true,
            ],
            "chainId": 4217,
            "type": "connect",
          },
          {
            "chainId": 42431,
            "type": "chainChanged",
          },
          {
            "type": "disconnect",
          },
        ],
        "restored": true,
      }
    `)
  })

  test('connects an existing instance, and restores nothing without a saved session', async () => {
    const instance = DefaultAccounts.create({
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const tempoId = TempoId.create({ chains, instance })

    expect({
      chainId: await tempoId.getChainId(),
      restored: await tempoId.restore(),
      same: (await tempoId.getInstance()) === instance,
    }).toMatchInlineSnapshot(`
      {
        "chainId": 4217,
        "restored": undefined,
        "same": true,
      }
    `)
  })

  test('refuses a chain outside `chains`', () => {
    expect(() =>
      TempoId.create({ chainId: 1, chains, transports }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[wagmi.ChainNotConfiguredError: Invalid chain: 1 is not a chain of the config. Add the chain to the config's \`chains\`, or set \`chainId\` to one of them.]`,
    )
  })
})

/** Returns a store with a saved Tempo ID session on Tempo mainnet, and the session's account. */
async function sessionStore() {
  const owner = Secp256k1.randomPrivateKey()
  const address = Address.fromPublicKey(
    Secp256k1.getPublicKey({ privateKey: owner }),
  )
  const privateKey = Secp256k1.randomPrivateKey()
  const authorization = KeyAuthorization.from({
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    chainId: BigInt(tempo.id),
    expiry: Math.floor(Date.now() / 1000) + 3600,
    type: 'secp256k1',
  })
  const signature = Secp256k1.sign({
    payload: KeyAuthorization.getSignPayload(authorization),
    privateKey: owner,
  })
  const store = Store.memory()
  await store.setItem(
    'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
    {
      state: {
        session: Session.from({
          accessKey: {
            account: address,
            chainId: tempo.id,
            keyAuthorization: KeyAuthorization.toRpc(
              KeyAuthorization.from(authorization, { signature }),
            ),
            privateKey,
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    },
  )
  return { address, store }
}
