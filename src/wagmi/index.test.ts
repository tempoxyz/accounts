/**
 * Tests of the wagmi connector's chain, the access token of the wagmi plugin's account read, the
 * initial load of a wagmi app, and of the connector's machine of `disconnect` calls.
 * @module
 */
import {
  connect,
  createConfig,
  createStorage,
  disconnect,
  getChainId,
  getConnection,
  getWalletClient,
  http,
  hydrate,
  mock,
  reconnect,
  sendCalls,
  signMessage,
  signTypedData,
} from '@wagmi/core'
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type * as Net from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { Address, Base64, Bytes, Hash, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { custom, MethodNotSupportedRpcError } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { sendTransaction, signTransaction } from 'viem/actions'
import { Actions, Transaction } from 'viem/tempo'
import {
  tempo,
  tempoDevnet,
  tempoLocalnet,
  tempoModerato,
} from 'viem/tempo/chains'
import { rolldown } from 'vite/rolldown'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import { createActor, getNextSnapshot, initialTransition } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Accounts from '../Accounts.js'
import { device } from '../plugins/device.js'
import { dialog } from '../plugins/dialog.js'
import { email } from '../plugins/email.js'
import { relay } from '../plugins/relay.js'
import { viem } from '../plugins/viem.js'
import * as Dpop from '../internal/Dpop.js'
import * as InternalSession from '../internal/Session.js'
import * as SignIn from '../internal/SignIn.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as Test from '../test/index.js'
import { machines, tempoId, wagmi } from './index.js'

describe('tempoId', () => {
  const chains = [tempo, tempoModerato, tempoDevnet] as const
  const transports = {
    [tempo.id]: http(),
    [tempoDevnet.id]: http(),
    [tempoModerato.id]: http(),
  }

  test.each(['address', 'signer'])(
    'reports a named account after its saved %s is corrected',
    async (field) => {
      const owner = Secp256k1.randomPrivateKey()
      const store = await sessionStore({ owner })
      const key =
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
      const saved = (await store.getItem(key)) as {
        state: { session: Session.Session }
        version: number
      }
      const other = createAccessKey({ chainId: tempoModerato.id, owner })
      await store.setItem(key, {
        ...saved,
        state: {
          session: {
            ...saved.state.session,
            accessKeys: [
              field === 'address'
                ? { ...other, account: '0xdead' }
                : { ...other, privateKey: '0x01' },
            ],
          },
        },
      })
      let context: Plugin.Context
      const config = createConfig({
        chains,
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [
              Plugin.from({
                id: 'capture',
                setup(value) {
                  context = value
                },
              }),
            ],
            store,
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports,
      })
      const connector = config.connectors[0]!
      await reconnect(config)
      const provider = await connector.getProvider({
        chainId: tempoModerato.id,
      })
      if (field === 'signer')
        expect(
          await provider.request({ method: 'eth_accounts' }),
        ).toMatchInlineSnapshot(`[]`)
      const changes: string[] = []
      provider.on('accountsChanged', (accounts) => changes.push(...accounts))

      await context!.session
        .change()
        .commit(Session.from({ ...saved.state.session, accessKeys: [other] }))

      await expect
        .poll(() => changes)
        .toEqual([Address.checksum(other.account)])
    },
  )

  test('reports a guest account when its saved public key becomes readable', async () => {
    let context: Plugin.Context
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          guest: true,
          plugins: [
            Plugin.from({
              id: 'capture',
              setup(value) {
                context = value
              },
            }),
          ],
          store: Store.memory(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports,
    })
    const connector = config.connectors[0]!
    await connector.getInstance()
    const guest = await SignIn.guest(context!, {
      change: context!.session.change(),
    })
    await context!.session.change().commit({ ...guest, publicKey: '0x04' })
    const provider = await connector.getProvider({ chainId: tempoModerato.id })
    const changes: string[] = []
    provider.on('accountsChanged', (accounts) => changes.push(...accounts))

    await SignIn.guest(context!, { change: context!.session.change() })

    await expect.poll(() => changes).toEqual([guest.address])
  })

  test('returns one provider when the chain resolver requests it again', async () => {
    let lookup: (() => void) | undefined
    let nested: Promise<tempoId.Provider> | undefined
    const chain = { ...tempo, id: 123456 }
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [
            viem((id) => {
              if (id !== chain.id) return {}
              lookup?.()
              return { chain }
            }),
          ],
          store: await sessionStore(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports,
    })
    const connector = config.connectors[0]!
    await reconnect(config)
    lookup = () => {
      lookup = undefined
      nested = connector.getProvider({ chainId: chain.id })
    }

    const provider = await connector.getProvider({ chainId: chain.id })

    expect((await nested) === provider).toMatchInlineSnapshot(`true`)
  })

  test.each(['creation', 'account read'])(
    'reports a named account when its chain was unavailable at %s',
    async (phase) => {
      const chain = { ...tempo, id: 123456 }
      let available = phase === 'account read'
      let context: Plugin.Context
      const config = createConfig({
        chains,
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [
              viem((id) => (available && id === chain.id ? { chain } : {})),
              Plugin.from({
                id: 'capture',
                setup(value) {
                  context = value
                },
              }),
            ],
            store: await sessionStore(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports,
      })
      const connector = config.connectors[0]!
      await reconnect(config)
      const provider = await connector.getProvider({ chainId: chain.id })
      const changes: string[] = []
      provider.on('accountsChanged', (accounts) => changes.push(...accounts))
      if (phase === 'account read') {
        available = false
        expect(
          await provider.request({ method: 'eth_accounts' }),
        ).toMatchInlineSnapshot(`[]`)
      }

      available = true
      const session = context!.session.get()!
      await context!.session.change().commit(Session.from({ ...session }))
      const accounts = await provider.request({ method: 'eth_accounts' })

      expect(accounts.length).toMatchInlineSnapshot(`1`)
      await expect.poll(() => changes).toEqual(accounts)
    },
  )

  test("keeps a named provider's account when a new access key raises its limit", async () => {
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          accessKey: {
            expiry: '1d',
            limits: [{ limit: '100', token: 'ousd' }],
          },
          clientId: 'https://app.example.com',
          plugins: [Test.dialog()],
          store: Store.memory(),
        }),
      ],
      transports,
    })
    const connector = config.connectors[0]!
    await connector.connect({ signIn })
    const provider = await connector.getProvider({ chainId: tempo.id })
    const changes: (readonly string[])[] = []
    provider.on('accountsChanged', (accounts) => changes.push(accounts))
    const before = await provider.request({ method: 'eth_accounts' })

    await connector.connect({
      accessKey: { expiry: '1d', limits: [{ limit: '200', token: 'ousd' }] },
      signIn: (instance, parameters) => instance.dialog.signIn(parameters),
    })
    const after = await provider.request({ method: 'eth_accounts' })

    expect(before.length).toMatchInlineSnapshot(`1`)
    expect(after[0] === before[0]).toMatchInlineSnapshot(`true`)
    expect(changes.length).toMatchInlineSnapshot(`0`)
  })

  test("uses the config's first chain without `chainId`", async () => {
    const config = createConfig({
      chains,
      connectors: [tempoId({ clientId: 'client_test' })],
      transports,
    })
    const connector = config.connectors[0]!

    const chainId = await connector.getChainId()
    const instance = await connector.getInstance()

    expect(chainId).toMatchInlineSnapshot(`4217`)
    expect(instance.config.chainId).toMatchInlineSnapshot(`4217`)
  })

  test('refuses `account: false` in the type, since a connection needs the address of a Tempo Account, and passes `accessKey: false`', async () => {
    const config = createConfig({
      chains,
      connectors: [
        tempoId({ accessKey: false, clientId: 'client_test' }),
        // @ts-expect-error A connection needs the address of a Tempo Account.
        tempoId({ account: false, clientId: 'client_test' }),
      ],
      transports,
    })

    const instance = await config.connectors[0]!.getInstance()

    expect(instance.config.account).toMatchInlineSnapshot(`undefined`)
  })

  test('uses the stored chain on the first getClient call unless the call names a chain', async () => {
    const store = Store.memory()
    function create() {
      return createConfig({
        chains: [tempo, tempoLocalnet],
        connectors: [tempoId({ clientId: 'client_test', store })],
        transports: {
          [tempo.id]: http(),
          [tempoLocalnet.id]: http(),
        },
      }).connectors[0]!
    }
    await create().switchChain!({ chainId: tempoLocalnet.id })

    const connector = create()
    const client = await connector.getClient!()
    const named = await connector.getClient!({ chainId: tempo.id })

    expect(await connector.getChainId()).toMatchInlineSnapshot(`1337`)
    expect(client.chain?.id).toMatchInlineSnapshot(`1337`)
    expect(named.chain?.id).toMatchInlineSnapshot(`4217`)
  })

  test('switchChain selects another chain of the config, and refuses one outside it', async () => {
    const config = createConfig({
      chains,
      connectors: [tempoId({ clientId: 'client_test' })],
      transports,
    })
    const connector = config.connectors[0]!
    const changes: unknown[] = []
    connector.emitter.on('change', (data) => changes.push(data))

    const provider = await connector.getProvider()
    const before = await provider.request({ method: 'eth_chainId' })
    const switched = await connector.switchChain!({ chainId: tempoDevnet.id })
    const after = await provider.request({ method: 'eth_chainId' })
    const chainId = await connector.getChainId()
    const client = await connector.getClient!()
    const refused = await connector.switchChain!({ chainId: 1 }).catch(
      (error: Error) => error,
    )

    expect(before).toMatchInlineSnapshot(`"0x1079"`)
    expect(after).toMatchInlineSnapshot(`"0x7a56"`)
    expect(switched.id).toMatchInlineSnapshot(`31318`)
    expect(chainId).toMatchInlineSnapshot(`31318`)
    expect(client.chain?.id).toMatchInlineSnapshot(`31318`)
    expect(changes.map((entry) => (entry as { chainId: number }).chainId))
      .toMatchInlineSnapshot(`
      [
        31318,
      ]
    `)
    expect(refused).toMatchInlineSnapshot(
      `[wagmi.ChainNotConfiguredError: Invalid chain: 1 is not a chain of the config. Add the chain to the config's \`chains\`, or set \`chainId\` to one of them.]`,
    )
  })

  test('uses the chain of `chainId`, also when it is not first', async () => {
    const config = createConfig({
      chains,
      connectors: [
        tempoId({ chainId: tempoDevnet.id, clientId: 'client_test' }),
      ],
      transports,
    })
    const connector = config.connectors[0]!

    const chainId = await connector.getChainId()
    const instance = await connector.getInstance()
    const configured = instance.config.chainId
    const client = await connector.getClient!()

    expect(chainId).toMatchInlineSnapshot(`31318`)
    expect(configured).toMatchInlineSnapshot(`31318`)
    expect(client.chain?.id).toMatchInlineSnapshot(`31318`)
  })

  test('keeps the chain of a later `connect` or switch after an earlier `connect` with `chainId` fails, the first chain after overlapping failures, also of calls that start together on repeated chains, a switch of the instance, also a queued one, and the chain of a redirect that left the page', async () => {
    const create = () =>
      createConfig({
        chains: [tempo, tempoModerato, tempoDevnet],
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [email()],
            store: Store.memory(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports: {
          [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
          [tempoDevnet.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
          [tempoModerato.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        },
      })
    /** Starts a `connect` with `chainId` whose sign-in rejects at `close`. */
    function pending(
      connector: ReturnType<typeof create>['connectors'][0],
      chainId: number = tempoModerato.id,
    ) {
      const closed = Promise.withResolvers<void>()
      const call = connector
        .connect({
          chainId,
          signIn: () =>
            closed.promise.then(() => {
              throw new DOMException(
                'The user closed the sign-in.',
                'AbortError',
              )
            }),
        } as never)
        .catch(() => undefined)
      return { call, close: closed.resolve }
    }
    const later = create().connectors[0]!
    const overlapping = create().connectors[0]!
    const switched = create().connectors[0]!

    // A later `connect` without `chainId` signs in on the chain of the earlier one.
    const first = pending(later)
    await expect.poll(() => later.getChainId()).toBe(tempoModerato.id)
    const second = later
      .connect({ signIn: () => new Promise(() => undefined) } as never)
      .catch(() => undefined)
    first.close()
    await first.call
    // Two overlapping calls on other chains fail.
    const a = pending(overlapping)
    await expect.poll(() => overlapping.getChainId()).toBe(tempoModerato.id)
    const b = pending(overlapping, tempoDevnet.id)
    await expect.poll(() => overlapping.getChainId()).toBe(tempoDevnet.id)
    a.close()
    b.close()
    await Promise.all([a.call, b.call])
    // Two calls that start together, before either switch applies, fail.
    const together = create().connectors[0]!
    const c = pending(together)
    const d = pending(together, tempoDevnet.id)
    await expect.poll(() => together.getChainId()).toBe(tempoDevnet.id)
    c.close()
    d.close()
    await Promise.all([c.call, d.call])
    // The second call selects the original chain while the first switch still waits.
    const original = create().connectors[0]!
    const away = pending(original)
    const back = pending(original, tempo.id)
    away.close()
    back.close()
    await Promise.all([away.call, back.call])
    // Three calls that start together, two of them on the same chain, fail.
    const repeated = create().connectors[0]!
    const calls = [
      pending(repeated),
      pending(repeated),
      pending(repeated, tempoDevnet.id),
    ]
    await expect.poll(() => repeated.getChainId()).toBe(tempoDevnet.id)
    for (const entry of calls) entry.close()
    await Promise.all(calls.map((entry) => entry.call))
    // The app selects the chain of an earlier call on the instance, after both switches apply.
    const selected = create().connectors[0]!
    const g = pending(selected)
    const h = pending(selected, tempoDevnet.id)
    await expect.poll(() => selected.getChainId()).toBe(tempoDevnet.id)
    const instance = await selected.getInstance()
    await instance.switchChain({ chainId: tempoModerato.id })
    g.close()
    h.close()
    await Promise.all([g.call, h.call])
    // The app starts a switch of the instance, which is still queued when the sign-in fails.
    const direct = create().connectors[0]!
    const k = pending(direct)
    await expect.poll(() => direct.getChainId()).toBe(tempoModerato.id)
    const switching = (await direct.getInstance()).switchChain({
      chainId: tempoDevnet.id,
    })
    k.close()
    await Promise.all([k.call, switching])
    // A sign-in that leaves the page for a redirect returns without a session.
    const redirected = create().connectors[0]!
    const left = await redirected
      .connect({
        chainId: tempoModerato.id,
        signIn: () => Promise.resolve(),
      } as never)
      .catch((error: Error) => error.name)
    // A switch that the connector queues before the failure settles after it.
    const third = pending(switched)
    await expect.poll(() => switched.getChainId()).toBe(tempoModerato.id)
    const queued = switched.switchChain!({ chainId: tempoDevnet.id })
    third.close()
    await third.call
    await queued

    expect({
      later: await later.getChainId(),
      direct: await direct.getChainId(),
      left,
      original: await original.getChainId(),
      overlapping: await overlapping.getChainId(),
      redirected: await redirected.getChainId(),
      repeated: await repeated.getChainId(),
      selected: await selected.getChainId(),
      together: await together.getChainId(),
      switched: await switched.getChainId(),
    }).toMatchInlineSnapshot(`
      {
        "direct": 31318,
        "later": 42431,
        "left": "wagmi.SignInIncompleteError",
        "original": 4217,
        "overlapping": 4217,
        "redirected": 42431,
        "repeated": 4217,
        "selected": 42431,
        "switched": 31318,
        "together": 4217,
      }
    `)
    void second
  })

  test('keeps the earlier chain of a held session after a `connect` with `chainId` that the user closes', async () => {
    const config = createConfig({
      chains: [tempo, tempoModerato],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [email()],
          store: await sessionStore(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: {
        [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        [tempoModerato.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
      },
    })
    const connector = config.connectors[0]!

    const closed = await connector
      .connect({
        accessKey: { expiry: Math.floor(Date.now() / 1000) + 86400 },
        chainId: tempoModerato.id,
        signIn: () =>
          Promise.reject(
            new DOMException('The user closed the sign-in.', 'AbortError'),
          ),
      } as never)
      .catch((error: Error) => error.name)
    const instance = await connector.getInstance()

    expect({
      accessKey: Number((await instance.session.get())?.accessKey?.chainId),
      chainId: await connector.getChainId(),
      closed,
    }).toMatchInlineSnapshot(`
      {
        "accessKey": 4217,
        "chainId": 4217,
        "closed": "UserRejectedRequestError",
      }
    `)
  })

  test('keeps the earlier chain after a `connect` with `chainId` that the user closes once the tokens refreshed', async () => {
    const store = await sessionStore()
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const saved = (await store.getItem(name)) as {
      state: { session: Session.Session }
      version: number
    }
    await store.setItem(name, {
      ...saved,
      state: {
        session: { ...saved.state.session, refreshToken: 'refresh-token' },
      },
    })
    const requests: string[] = []
    const config = createConfig({
      chains: [tempo, tempoModerato],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          fetch: (input) => {
            requests.push(new URL(String(input)).pathname)
            return Promise.resolve(
              Response.json({
                access_token: 'access-token-1',
                expires_in: 3600,
                refresh_token: 'refresh-token-1',
                token_type: 'Bearer',
              }),
            )
          },
          plugins: [email()],
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: {
        [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        [tempoModerato.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
      },
    })
    await reconnect(config)
    const connector = config.connectors[0]!

    // The app refreshes the tokens, such as at a request to its API, while the sign-in shows.
    const closed = await connector
      .connect({
        accessKey: { expiry: Math.floor(Date.now() / 1000) + 86400 },
        chainId: tempoModerato.id,
        signIn: async (instance: tempoId.Instance) => {
          await instance.session.refresh()
          throw new DOMException('The user closed the sign-in.', 'AbortError')
        },
      } as never)
      .catch((error: Error) => error.name)
    const session = await (await connector.getInstance()).session.get()

    expect({
      accessKey: Number(session?.accessKey?.chainId),
      accessToken: session?.accessToken,
      chainId: await connector.getChainId(),
      closed,
      requests,
      selection: await store.getItem(`${name}:chain`),
      wagmi: getConnection(config).chainId,
    }).toMatchInlineSnapshot(`
      {
        "accessKey": 4217,
        "accessToken": "access-token-1",
        "chainId": 4217,
        "closed": "UserRejectedRequestError",
        "requests": [
          "/oauth2/token",
        ],
        "selection": 4217,
        "wagmi": 4217,
      }
    `)
  })

  test('keeps the requested chain after a closed `connect` during which another instance saves a session without a grant identifier', async () => {
    const store = await sessionStore()
    const options = {
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    }
    let writer!: Plugin.Context
    const other = Accounts.create({
      ...options,
      chain: tempo.id,
      plugins: [
        Plugin.from({
          id: 'capture',
          setup(context) {
            writer = context
          },
        }),
      ],
      // The records of an earlier release hold no grant identifier.
      store: Store.from({
        ...store,
        setItem(name, value, settings) {
          if (name !== writer.session.name)
            return store.setItem(name, value, settings)
          const { state, version } = value as {
            state: { session: unknown }
            version: number
          }
          return store.setItem(
            name,
            { state: { session: state.session }, version },
            settings,
          )
        },
      }),
    })
    const held = (await other.session.get()) as Session.Session
    const config = createConfig({
      chains: [tempo, tempoModerato],
      connectors: [tempoId({ ...options, plugins: [email()], store })],
      transports: {
        [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        [tempoModerato.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
      },
    })
    await reconnect(config)
    const connector = config.connectors[0]!

    // The record can hold a sign-in of the same account, so the connector keeps its chain.
    const closed = await connector
      .connect({
        accessKey: { expiry: Math.floor(Date.now() / 1000) + 86400 },
        chainId: tempoModerato.id,
        signIn: async (instance: tempoId.Instance) => {
          await writer.session.change().commit(
            Session.from({
              ...held,
              accessToken: 'access-token-1',
              expiresAt: held.expiresAt! + 60_000,
            }),
          )
          await expect
            .poll(async () => (await instance.session.get())?.accessToken)
            .toBe('access-token-1')
          throw new DOMException('The user closed the sign-in.', 'AbortError')
        },
      } as never)
      .catch((error: Error) => error.name)

    expect(closed).toMatchInlineSnapshot(`"UserRejectedRequestError"`)
    expect(await connector.getChainId()).toMatchInlineSnapshot(`42431`)
  })

  test('keeps the earlier chain, also in the store, after a `connect` with `chainId` that the user closes', async () => {
    const store = Store.memory()
    const create = () =>
      createConfig({
        chains: [tempo, tempoModerato],
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [email()],
            store,
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports: {
          [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
          [tempoModerato.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        },
      })
    const config = create()
    // The user closes the dialog of the sign-in on Tempo testnet.
    const closed = await connect(config, {
      chainId: tempoModerato.id,
      connector: config.connectors[0]!,
      signIn: () =>
        Promise.reject(
          new DOMException('The user closed the sign-in.', 'AbortError'),
        ),
    } as never).catch((error: Error) => error.name)
    const after = await config.connectors[0]!.getChainId()

    // The next load, such as a reload of the page, reads the stored selection.
    const reloaded = create()
    await reconnect(reloaded)
    let signIn: number | undefined
    await connect(reloaded, {
      connector: reloaded.connectors[0]!,
      signIn: (instance: tempoId.Instance) => {
        signIn = instance.config.chainId
        return Promise.reject(
          new DOMException('The user closed the sign-in.', 'AbortError'),
        )
      },
    } as never).catch(() => undefined)

    expect({
      after,
      closed,
      reloaded: await reloaded.connectors[0]!.getChainId(),
      signIn,
      wagmi: getChainId(reloaded),
    }).toMatchInlineSnapshot(`
      {
        "after": 4217,
        "closed": "UserRejectedRequestError",
        "reloaded": 4217,
        "signIn": 4217,
        "wagmi": 4217,
      }
    `)
  })

  test("saves the Tempo Account of a session without an access key only beside a stored selection of the read's chain", async () => {
    const store = Store.memory()
    const clientId = 'client_1'
    const url = 'http://127.0.0.1:9'
    const name = `tempo-id:session:${JSON.stringify([url, clientId, tempo.id])}`
    // The user's Tempo Account has another address on each chain.
    const addresses: Record<string, Address.Address> = {
      [tempo.id]: '0x1111111111111111111111111111111111111111',
      [tempoModerato.id]: '0x2222222222222222222222222222222222222222',
    }
    const requests: string[] = []
    const fetch = ((input: RequestInfo | URL) => {
      const { pathname, searchParams } = new URL(String(input))
      if (pathname === '/oauth2/token') {
        requests.push('POST /oauth2/token')
        return Promise.resolve(
          Response.json({
            access_token: 'access-token-1',
            expires_in: 3600,
            refresh_token: 'refresh-token-1',
            token_type: 'Bearer',
          }),
        )
      }
      if (pathname !== '/v1/account') return Promise.resolve(Response.json({}))
      const chain = searchParams.get('chain')!
      requests.push(`GET /v1/account?chain=${chain}`)
      const address = addresses[chain]!
      return Promise.resolve(
        Response.json({
          id: 'user_1',
          tempo: [
            {
              address,
              config: {
                owners: [{ owner: address, type: 'privy', weight: 1 }],
                salt: `0x${'00'.repeat(32)}`,
                threshold: 1,
                version: '0x0',
              },
              realm: { id: 'default', name: 'Tempo' },
            },
          ],
        }),
      )
    }) as typeof globalThis.fetch
    // Holds the instance's context, through which the test commits a sign-in's session.
    let context: Plugin.Context | undefined
    const create = () =>
      createConfig({
        chains: [tempo, tempoModerato],
        connectors: [
          tempoId({
            clientId,
            fetch,
            plugins: [
              Plugin.from({
                id: 'context',
                setup(value) {
                  context = value
                },
              }),
            ],
            store,
            url,
          }),
        ],
        transports: { [tempo.id]: http(), [tempoModerato.id]: http() },
      })
    const connector = create().connectors[0]!
    const chainId = await connector.getChainId()
    // Another context on the store, such as a tab that closed since, selects Tempo testnet.
    await Accounts.create({
      chain: tempo.id,
      chains: [tempo.id, tempoModerato.id],
      clientId,
      fetch,
      store,
      url,
    }).switchChain({ chainId: tempoModerato.id })

    // A sign-in without an access key, such as through a dialog, sets a session without an account.
    await context!.session.change().commit(
      Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    )
    const connected = await connector.connect()
    // The connecting instance holds the account in memory.
    const accounts = await connector.getAccounts()
    const stored = (await store.getItem(name)) as {
      state: { session?: { account?: { address: string } } }
    }
    // A refresh writes the session with its new tokens, without the account.
    await context!.session.refresh({ refreshToken: 'refresh-token' })
    const refreshed = (await store.getItem(name)) as {
      state: { session?: { account?: unknown; refreshToken: string } }
    }
    const refreshedAccounts = await connector.getAccounts()
    // A later load, such as a reload of the page, selects Tempo testnet and reads its own account.
    const reloaded = create().connectors[0]!
    const reloadedChainId = await reloaded.getChainId()
    const reconnected = await reloaded.connect({ isReconnecting: true })

    expect({
      accounts,
      chainId,
      connected,
      reconnected,
      refreshed: {
        account: refreshed.state.session?.account,
        accounts: refreshedAccounts,
        refreshToken: refreshed.state.session?.refreshToken,
      },
      reloadedChainId,
      requests,
      selection: await store.getItem(`${name}:chain`),
      stored: stored.state.session?.account?.address,
    }).toMatchInlineSnapshot(`
      {
        "accounts": [
          "0x1111111111111111111111111111111111111111",
        ],
        "chainId": 4217,
        "connected": {
          "accounts": [
            "0x1111111111111111111111111111111111111111",
          ],
          "chainId": 4217,
        },
        "reconnected": {
          "accounts": [
            "0x2222222222222222222222222222222222222222",
          ],
          "chainId": 42431,
        },
        "refreshed": {
          "account": undefined,
          "accounts": [
            "0x1111111111111111111111111111111111111111",
          ],
          "refreshToken": "refresh-token-1",
        },
        "reloadedChainId": 42431,
        "requests": [
          "GET /v1/account?chain=4217",
          "POST /oauth2/token",
          "GET /v1/account?chain=42431",
        ],
        "selection": 42431,
        "stored": undefined,
      }
    `)
  })

  test('keeps a sign-out during the read of the stored chain after the account read of a session without an access key', async () => {
    const clientId = 'client_1'
    const url = 'http://127.0.0.1:9'
    const name = `tempo-id:session:${JSON.stringify([url, clientId, tempo.id])}`
    const address = '0x1111111111111111111111111111111111111111'
    const fetch = ((input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input))
      if (pathname !== '/v1/account') return Promise.resolve(Response.json({}))
      return Promise.resolve(
        Response.json({
          id: 'user_1',
          tempo: [
            {
              address,
              config: {
                owners: [{ owner: address, type: 'privy', weight: 1 }],
                salt: `0x${'00'.repeat(32)}`,
                threshold: 1,
                version: '0x0',
              },
              realm: { id: 'default', name: 'Tempo' },
            },
          ],
        }),
      )
    }) as typeof globalThis.fetch
    // After the account read, the connector reads the stored chain to save the account. The
    // sign-out runs during that read.
    const run = async (options: { selection: number }) => {
      const { selection } = options
      const memory = Store.memory()
      // Holds the first read of the stored chain from the sign-in on, until the test releases it.
      let gated = false
      const held: (() => void)[] = []
      const store = Store.from({
        ...memory,
        async getItem(key) {
          const value = await memory.getItem(key)
          if (!gated || key !== `${name}:chain` || held.length > 0) return value
          await new Promise<void>((resolve) => held.push(resolve))
          return value
        },
      })
      // Holds the instance's context, through which the test commits a sign-in's session.
      let context: Plugin.Context | undefined
      const connector = createConfig({
        chains: [tempo, tempoModerato],
        connectors: [
          tempoId({
            clientId,
            fetch,
            plugins: [
              Plugin.from({
                id: 'context',
                setup(value) {
                  context = value
                },
              }),
            ],
            store,
            url,
          }),
        ],
        transports: { [tempo.id]: http(), [tempoModerato.id]: http() },
      }).connectors[0]!
      await connector.getChainId()
      const instance = await connector.getInstance()
      // Another context on the store, such as a tab that closed since, selects `selection`.
      await Accounts.create({
        chain: tempo.id,
        chains: [tempo.id, tempoModerato.id],
        clientId,
        fetch,
        store: memory,
        url,
      }).switchChain({ chainId: selection })

      // A sign-in without an access key sets a session without an account, whose subscriber reads it.
      gated = true
      await context!.session.change().commit(
        Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      )
      await expect.poll(() => held.length).toBe(1)
      // The sign-out empties the session at once, and waits for the lock that the read holds.
      const signedOut = instance.signOut()
      await expect.poll(() => context!.session.get()).toBeUndefined()
      held[0]!()
      await signedOut

      return {
        accounts: await connector.getAccounts(),
        session: context!.session.get(),
        stored: (
          (await memory.getItem(name)) as { state?: { session?: unknown } }
        )?.state?.session,
      }
    }

    // A stored selection of another chain keeps the account in memory. A stored selection of the
    // read's chain saves it.
    const other = await run({ selection: tempoModerato.id })
    const same = await run({ selection: tempo.id })

    expect({ other, same }).toMatchInlineSnapshot(`
      {
        "other": {
          "accounts": [],
          "session": undefined,
          "stored": undefined,
        },
        "same": {
          "accounts": [],
          "session": undefined,
          "stored": undefined,
        },
      }
    `)
  })

  test('refuses a connection outside a browser without `store` before it signs in', async () => {
    const config = createConfig({
      chains,
      connectors: [tempoId({ clientId: 'client_test' })],
      transports,
    })
    const connector = config.connectors[0]!
    const signIns: unknown[] = []

    const error = await connector
      .connect({
        signIn: (_instance, parameters) => {
          signIns.push(parameters)
          return Promise.resolve()
        },
      })
      .catch((error: Error) => error)

    expect(signIns).toMatchInlineSnapshot(`[]`)
    expect(error).toMatchInlineSnapshot(
      `[wagmi.StoreRequiredError: The instance holds no session outside a browser without \`store\`, so no sign-in connects. Pass \`store\`, such as \`Store.memory()\`.]`,
    )
  })

  test('refuses a connection outside a page with `store` and the default dialog before it signs in', async () => {
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store: Store.memory(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports,
    })

    const error = await connect(config, {
      connector: config.connectors[0]!,
    }).catch((error: Error) => error)

    expect(error).toMatchInlineSnapshot(
      `[wagmi.SignInRequiredError: The connector has no sign-in plugin that signs in here without input: \`email\` and \`backend\` take input, and \`dialog\` needs a page. Pass \`signIn\` to \`connect\`, or add the \`passkey\`, \`redirect\`, or \`device\` plugin.]`,
    )
  })

  test('signs in outside a page with the first plugin after `dialog` that takes no input', async () => {
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [dialog(), device({ onCode() {} })],
          store: Store.memory(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports,
    })

    const error = await connect(config, {
      connector: config.connectors[0]!,
    }).catch((error: Error) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The code request received no response. Check the connection, and request a new code.]`,
    )
  })

  test('throws for a `chainId` that names no chain of the config', () => {
    const error = (() => {
      try {
        createConfig({
          chains: [tempo],
          connectors: [
            tempoId({ chainId: tempoDevnet.id, clientId: 'client_test' }),
          ],
          transports: { [tempo.id]: http() },
        })
      } catch (error) {
        return error
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `[wagmi.ChainNotConfiguredError: Invalid chain: 31318 is not a chain of the config. Add the chain to the config's \`chains\`, or set \`chainId\` to one of them.]`,
    )
  })

  test("reads no Tempo Account for a third-party client ID's session without an access key", async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          // A closed port: a read of the account rejects, as a page on another site without a CORS
          // grant does.
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })

    await reconnect(config)
    const { status } = getConnection(config)
    const error = await config.connectors[0]!.connect().catch(
      (error: Error) => error,
    )

    expect(status).toMatchInlineSnapshot(`"disconnected"`)
    expect(error).toMatchInlineSnapshot(
      `[wagmi.AccountUnavailableError: The session holds no access key, and Tempo ID returned no Tempo Account for the app on the chain. Sign in with \`accessKey\`, or on a page of a realm that creates accounts.]`,
    )
  })

  test("switches the chain of a third-party client ID's session without an access key, with no account read", async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const config = createConfig({
      chains: [tempo, tempoDevnet],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          // A closed port: a read of the account rejects, as a page on another site without a CORS
          // grant does.
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: {
        [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        [tempoDevnet.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
      },
    })
    const connector = config.connectors[0]!

    const switched = await connector.switchChain!({
      chainId: tempoDevnet.id,
    }).then(
      (chain) => chain.id,
      (error: Error) => error,
    )
    const chainId = await connector.getChainId()

    expect(switched).toMatchInlineSnapshot(`31318`)
    expect(chainId).toMatchInlineSnapshot(`31318`)
  })

  test('skips a stored session that another DPoP key binds at `reconnect`, and signs in again at `connect`', async () => {
    // A DPoP token names the thumbprint of its DPoP key in `cnf.jkt`, such as the DPoP key of an
    // earlier process whose `dpop` plugin kept no DPoP key in the store. Every request of the
    // session refuses that token, and only a sign-in replaces it.
    const accessToken = [
      { alg: 'RS256', typ: 'at+jwt' },
      { cnf: { jkt: Dpop.thumbprint(await Dpop.create()) }, sub: 'user_1' },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const store = await sessionStore({ accessToken })
    const requests: string[] = []
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'tempo-example-web',
          dpop: await Dpop.create(),
          fetch: (input, init) => {
            requests.push(new URL(String(input)).pathname)
            return globalThis.fetch(input, init)
          },
          plugins: [email()],
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    const connector = config.connectors[0]!

    const authorized = await connector.isAuthorized()
    await reconnect(config)
    const { status } = getConnection(config)
    // The sign-in starts with a code to the user's email, whose request reaches the closed port.
    const connected = await connect(config, {
      connector,
      signIn: (instance: tempoId.Instance<[ReturnType<typeof email>]>) =>
        instance.email.sendCode({ email: 'user@example.com' }),
    } as never).then(
      () => 'connected',
      (error: Error) => error.name,
    )

    expect({ authorized, connected, requests, status }).toMatchInlineSnapshot(`
        {
          "authorized": false,
          "connected": "Accounts.RequestError",
          "requests": [
            "/v1/auth/code",
          ],
          "status": "disconnected",
        }
      `)
  })

  test('signs with the access key for a call that names the connected account by address, and keeps the members of each action', async () => {
    const store = await sessionStore()
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      // A closed port: a call that reaches the RPC rejects.
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const { address } = getConnection(config)
    const client = await config.connectors[0]!.getClient!()
    const typedData = {
      domain: { name: 'Example' },
      message: { contents: 'hello' },
      primaryType: 'Mail',
      types: { Mail: [{ name: 'contents', type: 'string' }] },
    } as const

    const message = await signMessage(config, { message: 'hello' })
    const messageNamed = await signMessage(config, {
      account: address!,
      message: 'hello',
    }).catch((error: Error) => error.name)
    const wallet = await getWalletClient(config)
    const walletNamed = await wallet
      .signMessage({ account: address!, message: 'hello' })
      .catch((error: Error) => error.name)
    const scopedNamed = await wallet
      .scope({ signal: new AbortController().signal })
      .signMessage({ account: address!, message: 'hello' })
      .catch((error: Error) => error.name)
    const deployed = await wallet
      .deployContract({ abi: [], account: address!, bytecode: '0x00' })
      // The closed port refuses the first request, which names the path that the call took.
      .catch((error: Error) => /"method":"(\w+)"/.exec(error.message)?.[1])
    const transferred = await (
      client as unknown as {
        token: { transferSync: (parameters: unknown) => Promise<unknown> }
      }
    ).token
      .transferSync({
        account: address!,
        amount: 1n,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: Error) => /"method":"(\w+)"/.exec(error.message)?.[1])
    const funded = await (
      client as unknown as {
        faucet: { fundSync: (parameters: unknown) => Promise<unknown> }
      }
    ).faucet
      .fundSync({ account: address! })
      .catch((error: Error) => /"method":"(\w+)"/.exec(error.message)?.[1])
    const authorized = await (
      client as unknown as {
        accessKey: {
          signAuthorization: (parameters: unknown) => Promise<unknown>
        }
      }
    ).accessKey
      .signAuthorization({
        account: address!,
        expiry: Math.floor(Date.now() / 1000) + 3600,
        key: '0x0000000000000000000000000000000000000002',
        owner: privateKeyToAccount(generatePrivateKey()),
      })
      .catch((error: Error) => error.name)
    const typed = await signTypedData(config, typedData)
    const typedNamed = await signTypedData(config, {
      ...typedData,
      account: address!,
    }).catch((error: Error) => error.name)

    expect(messageNamed === message).toMatchInlineSnapshot(`true`)
    expect(walletNamed === message).toMatchInlineSnapshot(`true`)
    expect(scopedNamed === message).toMatchInlineSnapshot(`true`)
    expect(deployed).toMatchInlineSnapshot(`"eth_call"`)
    expect(transferred).toMatchInlineSnapshot(`"eth_call"`)
    expect(funded).toMatchInlineSnapshot(`"tempo_fundAddress"`)
    expect(authorized).toMatchInlineSnapshot(`"HttpRequestError"`)
    expect(typedNamed === typed).toMatchInlineSnapshot(`true`)
    expect(
      typeof (
        client as unknown as { token: { transfer: { estimateGas: unknown } } }
      ).token.transfer.estimateGas,
    ).toMatchInlineSnapshot(`"function"`)
  })

  test('sends the calls of `sendCalls`, `sendCallsSync`, and tree-shakable actions with the access key, for a call that names the connected account', async () => {
    const methods: string[] = []
    const store = await sessionStore()
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: {
        // An RPC without EIP-5792, which refuses every other method.
        [tempo.id]: custom(
          {
            request(args) {
              methods.push(args.method)
              if (args.method === 'eth_chainId')
                return Promise.resolve('0x1079')
              if (args.method === 'wallet_sendCalls')
                return Promise.reject(
                  new MethodNotSupportedRpcError(new Error(args.method)),
                )
              return Promise.reject(new Error('Method not supported.'))
            },
          },
          { retryCount: 0 },
        ),
      },
    })
    await reconnect(config)
    const { address } = getConnection(config)

    await sendCalls(config, {
      account: address!,
      calls: [{ to: '0x0000000000000000000000000000000000000001' }],
      experimental_fallback: true,
    }).catch(() => undefined)
    const client = await config.connectors[0]!.getClient!()
    await (
      client as unknown as {
        sendCallsSync: (parameters: unknown) => Promise<unknown>
      }
    )
      .sendCallsSync({
        account: address!,
        calls: [{ to: '0x0000000000000000000000000000000000000001' }],
        experimental_fallback: true,
      })
      .catch(() => undefined)
    // Viem's tree-shakable actions, such as `token.grantRolesSync`, send the address as a
    // JSON-RPC account.
    await Actions.token
      .grantRolesSync(
        client as never,
        {
          account: address!,
          roles: ['issuer'],
          to: '0x0000000000000000000000000000000000000001',
          token: '0x20c0000000000000000000000000000000000000',
        } as never,
      )
      .catch(() => undefined)
    const signed = await signTransaction(
      client as never,
      {
        account: address!,
        calls: [{ to: '0x0000000000000000000000000000000000000001' }],
        feeToken: '0x20c0000000000000000000000000000000000000',
        gas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
      } as never,
    ).catch((error: Error) => error.name)

    expect(methods.includes('eth_sendTransaction')).toMatchInlineSnapshot(
      `false`,
    )
    expect(methods.includes('eth_signTransaction')).toMatchInlineSnapshot(
      `false`,
    )
    expect(String(signed).slice(0, 4)).toMatchInlineSnapshot(`"0x76"`)
  })

  test('stops a call that names the connected account by address on a scope whose signal aborted', async () => {
    const methods: string[] = []
    const store = await sessionStore()
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: {
        // An RPC that records each request that reaches it, and refuses every method but the chain's.
        [tempo.id]: custom(
          {
            request(args) {
              methods.push(args.method)
              if (args.method === 'eth_chainId')
                return Promise.resolve('0x1079')
              return Promise.reject(new Error('Method not supported.'))
            },
          },
          { retryCount: 0 },
        ),
      },
    })
    await reconnect(config)
    const { address } = getConnection(config)
    const client = await config.connectors[0]!.getClient!()
    const controller = new AbortController()
    controller.abort()
    const scoped = (
      client as unknown as {
        scope: (options: { signal: AbortSignal }) => unknown
      }
    ).scope({ signal: controller.signal })
    methods.length = 0

    // Without `chain`, Viem reads no chain ID, so the wallet request is the call's first request.
    const error = await sendTransaction(
      scoped as never,
      {
        account: address!,
        chain: null,
        to: '0x0000000000000000000000000000000000000001',
      } as never,
    ).catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"TransactionExecutionError"`)
    expect(methods).toMatchInlineSnapshot(`[]`)
  })

  test('signs the calldata of a wallet request that names it `input`, on the provider and the client', async () => {
    const raw: string[] = []
    const store = await sessionStore()
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: {
        // An RPC that records each signed transaction, and refuses every other method.
        [tempo.id]: custom(
          {
            request(args) {
              if (args.method === 'eth_chainId')
                return Promise.resolve('0x1079')
              // The keychain's `getKey` read of an access key that the chain has not registered.
              if (
                args.method === 'eth_call' &&
                (
                  args.params as readonly { data?: string }[]
                )[0]?.data?.startsWith('0xbc298553')
              )
                return Promise.resolve(`0x${'00'.repeat(160)}`)
              if (args.method === 'eth_sendRawTransaction') {
                raw.push((args.params as readonly string[])[0]!)
                return Promise.resolve(`0x${'11'.repeat(32)}`)
              }
              return Promise.reject(new Error('Method not supported.'))
            },
          },
          { retryCount: 0 },
        ),
      },
    })
    await reconnect(config)
    const { address } = getConnection(config)
    const connector = config.connectors[0]!
    const provider = await connector.getProvider()
    const client = (await connector.getClient!()) as unknown as {
      request: (parameters: unknown) => Promise<unknown>
    }
    const request = {
      feeToken: '0x20c0000000000000000000000000000000000000',
      from: address!,
      gas: '0x186a0',
      input: '0x12345678',
      maxFeePerGas: '0x1',
      maxPriorityFeePerGas: '0x1',
      nonce: '0x0',
      to: '0x0000000000000000000000000000000000000001',
    }
    const calldata = (serialized: unknown) =>
      Transaction.deserialize(serialized as `0x76${string}`).calls?.map(
        (call) => call.data,
      )

    const signed = await provider.request({
      method: 'eth_signTransaction',
      params: [request],
    } as never)
    await client.request({ method: 'eth_sendTransaction', params: [request] })

    expect(calldata(signed)).toMatchInlineSnapshot(`
      [
        "0x12345678",
      ]
    `)
    expect(calldata(raw[0])).toMatchInlineSnapshot(`
      [
        "0x12345678",
      ]
    `)
  })

  test('reconnects to a session that another context saved with the DPoP key of the connector, over a held session that another DPoP key binds', async () => {
    const dpop = await Dpop.create()
    const token = (key: Dpop.Dpop) =>
      [
        { alg: 'RS256', typ: 'at+jwt' },
        { cnf: { jkt: Dpop.thumbprint(key) }, sub: 'user_1' },
      ]
        .map((part) =>
          Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
        )
        .concat('signature')
        .join('.')
    // A store that processes share, such as `Store.redis`.
    const store = Store.from({
      ...(await sessionStore({ accessToken: token(await Dpop.create()) })),
      local: false,
    })
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          dpop,
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    const connector = config.connectors[0]!
    await reconnect(config)
    const before = getConnection(config).status

    // Another context with the same DPoP key, such as another process, saves its sign-in.
    await store.setItem(
      key,
      await (await sessionStore({ accessToken: token(dpop) })).getItem(key),
    )
    const authorized = await connector.isAuthorized()
    await reconnect(config)

    expect({ after: getConnection(config).status, authorized, before })
      .toMatchInlineSnapshot(`
        {
          "after": "connected",
          "authorized": true,
          "before": "disconnected",
        }
      `)
  })

  test("reconnects to a session that another instance saved to the shared store after the connector's first read", async () => {
    // A store that processes share, such as `Store.redis`.
    const store = Store.from({ ...Store.memory(), local: false })
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const saved = await (await sessionStore()).getItem(key)
    const signIns: string[] = []
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [
            Plugin.from({
              hooks: {
                afterSignIn: (_context, session) => {
                  signIns.push(session.user!.id)
                },
              },
              id: 'record',
            }),
          ],
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const before = getConnection(config).status

    // Another instance on the store, such as one of another process, saves its sign-in.
    await store.setItem(key, saved)
    await reconnect(config)

    expect({ after: getConnection(config).status, before })
      .toMatchInlineSnapshot(`
      {
        "after": "connected",
        "before": "disconnected",
      }
    `)
    await expect.poll(() => signIns).toEqual(['user_1'])
  })

  test("revokes the refresh token of a tab's sign-in that another tab's `disconnect` erases from the shared store unread", async () => {
    const store = Store.memory()
    const revoked: (string | null)[] = []
    // The empty write of the other tab's sign-out, which waits for the tab's sign-in.
    const writes: (() => void)[] = []
    const tab = revoking({ revoked, store, user: 'user_1' })
    const other = revoking({
      revoked,
      store: Store.from({
        ...store,
        async setItem(key, value, options) {
          if (key === sessionKey('http://127.0.0.1:9', tempo.id))
            await new Promise<void>((resolve) => writes.push(resolve))
          await store.setItem(key, value, options)
        },
      }),
      user: 'user_2',
    })
    await Promise.all([reconnect(tab.config), reconnect(other.config)])

    // The other tab reads the empty store, the tab signs in, and then the empty write lands.
    const disconnected = disconnect(other.config, {
      connector: other.config.connectors[0]!,
    })
    await expect.poll(() => writes.length).toBe(1)
    await tab.signIn()
    writes[0]!()
    await disconnected
    await expect.poll(() => tab.context().session.get()).toBeUndefined()
    // The revocation runs in the background, so a later hold of the lock follows it.
    await tab.context().session.exclusive(() => Promise.resolve())

    expect(revoked).toMatchInlineSnapshot(`
      [
        "refresh-user_1",
      ]
    `)
  })

  test("revokes both refresh tokens when two tabs' sign-ins overlap and one tab disconnects at once", async () => {
    const store = Store.memory()
    const revoked: (string | null)[] = []
    const tab = revoking({ revoked, store, user: 'user_1' })
    const other = revoking({ revoked, store, user: 'user_2' })
    await Promise.all([reconnect(tab.config), reconnect(other.config)])
    // A hold of the lock, such as a refresh's, delays each revocation until the sign-out empties the store.
    const release = Promise.withResolvers<void>()
    const holding = other.context().session.exclusive(() => release.promise)

    // Each sign-in reads the empty store, so neither tab reads the session that the later save replaces.
    await Promise.all([tab.signIn(), other.signIn()])
    const disconnected = disconnect(other.config, {
      connector: other.config.connectors[0]!,
    })
    await expect.poll(() => other.context().session.get()).toBeUndefined()
    release.resolve()
    await Promise.all([disconnected, holding])
    await expect.poll(() => tab.context().session.get()).toBeUndefined()
    await tab.context().session.exclusive(() => Promise.resolve())

    expect(revoked.sort((a, b) => a!.localeCompare(b!))).toMatchInlineSnapshot(`
      [
        "refresh-user_1",
        "refresh-user_2",
      ]
    `)
  })

  test("keeps another wallet's connection when another tab's sign-in saves a session to the shared store", async () => {
    const create = tabs()
    const tab = create()
    const other = create()
    await Promise.all([reconnect(tab), reconnect(other)])
    // The other tab connects the other wallet.
    await connect(other, { connector: other.connectors[1]! })
    const changes: unknown[] = []
    ;(await other.connectors[0]!.getProvider()).on(
      'accountsChanged',
      (accounts) => changes.push(accounts),
    )

    // The first tab connects with a sign-in, so wagmi's storage names its connection. The sign-in
    // saves the session that the other tab's instance receives.
    await connect(tab, { connector: tab.connectors[0]!, signIn } as never)
    await expect.poll(() => changes.length).toBe(1)
    // The connector reads wagmi's storage once before it connects.
    await other.storage!.getItem('store')

    expect({
      other: getConnection(other).connector?.id,
      tab: getConnection(tab).connector?.id,
    }).toMatchInlineSnapshot(`
      {
        "other": "mock",
        "tab": "tempoId",
      }
    `)
  })

  test("connects each tab to the shared store's session when two tabs' sign-ins overlap", async () => {
    const create = tabs()
    const tab = create()
    const other = create()
    await Promise.all([reconnect(tab), reconnect(other)])

    // Both tabs sign in at once, and the shared store keeps the session that saves last.
    await Promise.all([
      connect(tab, { connector: tab.connectors[0]!, signIn } as never),
      connect(other, { connector: other.connectors[0]!, signIn } as never),
    ])
    const accountOf = async (config: typeof tab) => {
      const instance =
        (await config.connectors[0]!.getInstance()) as unknown as {
          session: { get: () => Promise<Session.Any | undefined> }
        }
      const session = (await instance.session.get()) as
        | { account?: { address: string } | undefined }
        | undefined
      return session?.account?.address
    }
    await expect
      .poll(async () => (await accountOf(tab)) === (await accountOf(other)))
      .toBe(true)
    const held = await accountOf(tab)

    expect({
      other: getConnection(other).address === held,
      tab: getConnection(tab).address === held,
    }).toMatchInlineSnapshot(`
      {
        "other": true,
        "tab": true,
      }
    `)
  })

  test.each(['remove change', 'restore setup'] as const)(
    'clears a late connection when an observer requests %s',
    async (observer) => {
      const writing = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const config = createConfig({
        chains,
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            store: await sessionStore(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        storage: createStorage({
          storage: {
            getItem: () => null,
            removeItem: () => {},
            async setItem(name) {
              if (name !== 'wagmi.recentConnectorId') return
              writing.resolve()
              await release.promise
            },
          },
        }),
        transports,
      })
      const connector = config.connectors[0]!
      const setup = connector.emitter._emitter.listeners('connect')[0]!
      const instance = await connector.getInstance()
      const connecting = connect(config, { connector })
      await writing.promise
      const change = () => {}
      connector.emitter.on('change', change)
      connector.emitter.once('disconnect', () => {
        if (observer === 'restore setup') connector.emitter.on('connect', setup)
        else connector.emitter.off('change', change)
      })
      await instance.signOut()
      release.resolve()
      await connecting
      expect(getConnection(config).status).toMatchInlineSnapshot(`"connected"`)

      await connector.disconnect()
      expect(getConnection(config).status).toMatchInlineSnapshot(
        `"disconnected"`,
      )
    },
  )

  test.each([
    ['before', 'direct'],
    ['before', 'wrapped'],
    ['after', 'direct'],
    ['after', 'wrapped'],
    ['after', 'subscribed'],
  ] as const)(
    'clears a shared config that registers %s the config whose row ends first (%s connector)',
    async (order, method) => {
      const owner = createConfig({
        chains,
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [Test.dialog()],
            store: await sessionStore(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports,
      })
      const connector = owner.connectors[0]!
      const first =
        order === 'after' ? owner : createConfig({ chains, transports })
      const writing = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const second = createConfig({
        chains,
        storage: createStorage({
          storage: {
            getItem: () => null,
            removeItem: () => {},
            async setItem(name) {
              if (name !== 'wagmi.recentConnectorId') return
              writing.resolve()
              await release.promise
            },
          },
        }),
        transports,
      })
      if (method === 'subscribed') await disconnect(second, { connector })
      if (order === 'after')
        await connect(first, { connector, signIn } as never)
      const connecting = connect(second, {
        connector:
          method !== 'wrapped'
            ? connector
            : {
                ...connector,
                async connect(options) {
                  await Promise.resolve()
                  return connector.connect(options)
                },
              },
      })
      await writing.promise
      const events: string[] = []
      connector.emitter.on('disconnect', () => events.push('disconnect'))
      try {
        if (order === 'before') await connect(first, { connector })
        expect(first.state.connections.size).toMatchInlineSnapshot(`1`)
        await (await connector.getInstance()).signOut()
        expect(first.state.connections.size).toMatchInlineSnapshot(`0`)
      } finally {
        release.resolve()
        await connecting
      }
      expect(second.state.connections.size).toMatchInlineSnapshot(`1`)

      await connector.disconnect()

      expect(second.state.connections.size).toMatchInlineSnapshot(`0`)
      await connector.disconnect()
      expect(events).toEqual(['disconnect', 'disconnect'])
    },
  )

  test('does not track an app observer that switches from connect to disconnect', async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    const events: string[] = []
    const observe = () => {}
    connector.emitter.on('connect', observe)
    await connect(config, { connector, signIn } as never)
    connector.emitter.off('connect', observe)
    connector.emitter.on('change', observe)
    connector.emitter.on('disconnect', () => events.push('disconnect'))

    await (await connector.getInstance()).signOut()
    await connector.disconnect()

    expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
      ]
    `)
  })

  test('ignores app registrations after a delayed connector rejects', async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn } as never)
    const other = createConfig({ chains, transports })
    await expect(
      connect(other, {
        connector: {
          ...connector,
          async connect(options) {
            await Promise.resolve()
            return connector.connect({ ...options, chainId: 1 })
          },
        },
      }),
    ).rejects.toMatchObject({ name: 'wagmi.ChainNotConfiguredError' })

    const events: string[] = []
    connector.emitter.off('connect', () => {})
    connector.emitter.on('change', () => {})
    connector.emitter.on('disconnect', () => events.push('disconnect'))
    await (await connector.getInstance()).signOut()
    await connector.disconnect()
    await connector.disconnect()

    expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
      ]
    `)
  })

  test('emits one disconnect after a direct connect reuses the session', async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    const events: string[] = []
    const observe = () => {}
    connector.emitter.on('connect', observe)
    await connect(config, { connector, signIn } as never)
    await connector.connect()
    connector.emitter.off('connect', observe)
    connector.emitter.on('change', observe)
    connector.emitter.on('disconnect', () => events.push('disconnect'))

    await (await connector.getInstance()).signOut()
    expect(config.state.connections.has(connector.uid)).toBe(false)
    await connector.disconnect()

    expect(events).toEqual(['disconnect'])
  })

  test('rejects a disconnect listener error after delivering to wagmi', async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    const error = new Error('Disconnect listener failed.')
    connector.emitter.once('disconnect', () => {
      throw error
    })
    await connect(config, { connector, signIn } as never)

    await expect(connector.disconnect()).rejects.toBe(error)
    expect(config.state.connections.has(connector.uid)).toBe(false)

    await connector.disconnect()
    expect(config.state.connections.has(connector.uid)).toBe(false)
  })

  test('emits one disconnect when an earlier observer detaches the wagmi handler', async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    const events: string[] = []
    function observe() {
      events.push('disconnect')
      connector.emitter.off('disconnect', handler)
    }
    connector.emitter.on('disconnect', observe)
    await connect(config, { connector, signIn } as never)
    const handler = connector.emitter._emitter
      .listeners('disconnect')
      .find((listener) => listener !== observe)!

    await (await connector.getInstance()).signOut()
    expect(config.state.connections.has(connector.uid)).toMatchInlineSnapshot(
      `false`,
    )
    await connector.disconnect()

    expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
      ]
    `)
  })

  test('keeps a completed disconnect when a later observer throws', async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn } as never)
    const events: string[] = []
    const error = new Error('Disconnect listener failed.')
    connector.emitter.on('disconnect', () => events.push('disconnect'))
    connector.emitter.once('disconnect', () => {
      throw error
    })

    await expect(connector.disconnect()).rejects.toBe(error)
    expect(config.state.connections.has(connector.uid)).toBe(false)
    await connector.disconnect()

    expect(events).toEqual(['disconnect'])
  })

  test.each(['removed', 'retained'] as const)(
    'clears a replacement once when an observer moves during reconnect and is %s',
    async (subscription) => {
      const config = tabs()()
      const connector = config.connectors[0]!
      const instance = await connector.getInstance()
      await instance.dialog.signIn()
      await expect.poll(() => getConnection(config).status).toBe('connected')
      await connect(config, { connector: config.connectors[1]! })

      const ready = Promise.withResolvers<void>()
      const publish = Promise.withResolvers<void>()
      const events: string[] = []
      connector.emitter.on('disconnect', () => events.push('disconnect'))
      const observe = () => {}
      connector.emitter.on('connect', observe)
      const connecting = reconnect(config, {
        connectors: [
          {
            ...connector,
            async connect(options) {
              const result = await connector.connect(options)
              ready.resolve()
              await publish.promise
              return result
            },
          },
        ],
      })
      await ready.promise
      try {
        await instance.signOut()
        expect(config.state.connections.has(connector.uid)).toBe(false)
        connector.emitter.off('connect', observe)
        connector.emitter.on('change', observe)
        connector.emitter.on('disconnect', observe)
        if (subscription === 'removed') {
          connector.emitter.off('change', observe)
          connector.emitter.off('disconnect', observe)
        }
      } finally {
        publish.resolve()
        await connecting
      }
      expect(config.state.connections.has(connector.uid)).toBe(true)

      await connector.disconnect()
      expect(config.state.connections.has(connector.uid)).toBe(false)
      await connector.disconnect()

      expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
        "disconnect",
      ]
    `)
    },
  )

  test.each(['before', 'during'] as const)(
    'emits one disconnect with a change observer added %s instance connection',
    async (when) => {
      const config = tabs()()
      const connector = config.connectors[0]!
      const observe = () => connector.emitter.on('change', () => {})
      connector.emitter.on('connect', () => {
        if (when === 'during') observe()
      })
      if (when === 'before') observe()
      const instance = await connector.getInstance()
      await instance.dialog.signIn()
      await expect.poll(() => getConnection(config).status).toBe('connected')
      const events: string[] = []
      connector.emitter.on('disconnect', () => events.push('disconnect'))

      await instance.signOut()
      await connector.disconnect()

      expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
      ]
    `)
    },
  )

  test.each(['before', 'after'] as const)(
    'ignores app change observers added %s the end of a reconnected session',
    async (when) => {
      const config = createConfig({
        chains,
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            store: await sessionStore(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports,
      })
      const connector = config.connectors[0]!
      const events: string[] = []
      connector.emitter.on('connect', () => {})
      connector.emitter.on('disconnect', () => events.push('disconnect'))
      await reconnect(config)
      expect(config.state.connections.has(connector.uid)).toMatchInlineSnapshot(
        `true`,
      )

      if (when === 'before') connector.emitter.on('change', () => {})
      await (await connector.getInstance()).signOut()
      if (when === 'after') connector.emitter.on('change', () => {})
      expect(config.state.connections.has(connector.uid)).toMatchInlineSnapshot(
        `false`,
      )
      await connector.disconnect()

      expect(events).toMatchInlineSnapshot(`
        [
          "disconnect",
        ]
      `)
    },
  )

  test('emits no second disconnect when the instance already signed out', async () => {
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store: await sessionStore(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports,
    })
    const connector = config.connectors[0]!
    const events: string[] = []
    connector.emitter.on('connect', () => {})
    connector.emitter.on('change', () => {})
    connector.emitter.on('disconnect', () => events.push('disconnect'))
    await reconnect(config)
    const instance = await connector.getInstance()

    // Only the app's connect handler remains, even when setup runs again.
    expect(connector.emitter.listenerCount('connect')).toBe(1)
    await connector.setup?.()
    await instance.signOut()
    const status = getConnection(config).status
    await connector.disconnect()

    expect(status).toMatchInlineSnapshot(`"disconnected"`)
    expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
      ]
    `)
  })

  test("connects a tab whose Tempo ID connection another tab's sign-out ended again at that tab's next sign-in", async () => {
    const create = tabs()
    const tab = create()
    const other = create()
    await Promise.all([reconnect(tab), reconnect(other)])
    // The other tab connects Tempo ID with a sign-in of its own.
    await connect(other, { connector: other.connectors[0]!, signIn } as never)
    const instance = (await tab.connectors[0]!.getInstance()) as unknown as {
      dialog: { signIn: () => Promise<unknown> }
      signOut: () => Promise<void>
    }

    // The first tab signs out, and signs in again.
    await expect
      .poll(async () => (await tab.connectors[0]!.getAccounts()).length)
      .toBe(1)
    await instance.signOut()
    await expect.poll(() => getConnection(other).status).toBe('disconnected')
    await instance.dialog.signIn()

    await expect.poll(() => getConnection(other).status).toBe('connected')
    expect(getConnection(other).connector?.id).toMatchInlineSnapshot(
      `"tempoId"`,
    )
  })

  test('keeps a wallet that the tab connected after its Tempo ID connection ended, at the next sign-in of the instance', async () => {
    const config = tabs()()
    await reconnect(config)
    await connect(config, { connector: config.connectors[0]!, signIn } as never)
    const instance = (await config.connectors[0]!.getInstance()) as unknown as {
      dialog: { signIn: () => Promise<unknown> }
      signOut: () => Promise<void>
    }
    const changes: unknown[] = []
    ;(await config.connectors[0]!.getProvider()).on(
      'accountsChanged',
      (accounts) => changes.push(accounts),
    )

    // The session ends outside `disconnect`, and the tab connects the other wallet.
    await instance.signOut()
    await connect(config, { connector: config.connectors[1]! })
    await instance.dialog.signIn()
    await expect.poll(() => changes.length).toBe(1)
    // The connector reads wagmi's storage once before it connects.
    await config.storage!.getItem('store')

    expect(getConnection(config).connector?.id).toMatchInlineSnapshot(`"mock"`)
  })

  test('delivers one disconnect when a listener before wagmi throws', async () => {
    const tab = tabs()
    const first = tab()
    await connect(first, { connector: first.connectors[0]!, signIn })
    const config = tab()
    const connector = config.connectors[0]!
    connector.emitter.once('disconnect', () => {
      throw new Error('Interrupted.')
    })
    await reconnect(config)

    const results = await Promise.allSettled([
      connector.disconnect(),
      connector.disconnect(),
    ])

    expect(results.map((result) => result.status).sort())
      .toMatchInlineSnapshot(`
      [
        "fulfilled",
        "rejected",
      ]
    `)
    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  })

  test('delivers disconnect to listeners registered before the connector factory', async () => {
    const events: string[] = []
    const factory = tempoId({
      clientId: 'https://app.example.com',
      plugins: [Test.dialog()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const config = createConfig({
      chains,
      connectors: [
        (options) => {
          const record = () => {
            events.push('record')
          }
          options.emitter.on('disconnect', record)
          options.emitter.once('disconnect', () => {
            events.push('once')
            throw new Error('Interrupted.')
          })
          options.emitter.once('disconnect', record)
          return factory(options)
        },
      ],
      transports,
    })
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn })

    const results = await Promise.allSettled([
      connector.disconnect(),
      connector.disconnect(),
    ])

    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ])
    expect(events).toEqual(['record', 'once', 'record'])
    expect(getConnection(config).status).toBe('disconnected')

    await connect(config, { connector, signIn })
    await connector.disconnect()
    expect(events).toEqual(['record', 'once', 'record', 'record'])
    expect(getConnection(config).status).toBe('disconnected')
  })

  test('does not replay a disconnect when a listener after wagmi throws', async () => {
    const tab = tabs()
    const first = tab()
    await connect(first, { connector: first.connectors[0]!, signIn })
    const config = tab()
    const connector = config.connectors[0]!
    await reconnect(config)
    const events: string[] = []
    connector.emitter.on('disconnect', () => events.push('first'))
    connector.emitter.once('disconnect', () => {
      throw new Error('Interrupted.')
    })
    connector.emitter.on('disconnect', () => events.push('last'))

    const results = await Promise.allSettled([
      connector.disconnect(),
      connector.disconnect(),
    ])

    expect(events).toEqual(['first', 'last'])
    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ])
    expect(getConnection(config).status).toBe('disconnected')
  })

  test('disconnects again after an app disconnect listener throws', async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn })
    connector.emitter.once('disconnect', () => {
      throw new Error('Listener failed.')
    })

    await expect(connector.disconnect()).rejects.toThrow('Listener failed.')
    await connect(config, { connector, signIn })
    await connector.disconnect()

    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  })

  test('ends the connection when a later overlapping sign-out hook rejects', async () => {
    const last = Promise.withResolvers<void>()
    let calls = 0
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [
            Plugin.from({
              hooks: {
                beforeSignOut: () => (++calls === 2 ? last.promise : undefined),
              },
              id: 'hold',
            }),
          ],
          store: await sessionStore(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports,
    })
    await reconnect(config)
    const connector = config.connectors[0]!
    const events: string[] = []
    connector.emitter.on('disconnect', () => events.push('disconnect'))

    const first = connector.disconnect()
    const second = connector.disconnect().catch((error: Error) => error.message)
    await first
    last.reject(new Error('Hook failed.'))

    expect(await second).toMatchInlineSnapshot(`"Hook failed."`)
    expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
      ]
    `)
    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  })

  test.each([1, 2])(
    'connects the session of a sign-in during the sign-out of %i calls of `disconnect`',
    async (calls) => {
      const release = Promise.withResolvers<void>()
      const config = tabs({
        plugins: [
          Plugin.from({
            hooks: { beforeSignOut: () => release.promise },
            id: 'hold',
          }),
        ],
      })()
      const connector = config.connectors[0]!
      await connect(config, { connector, signIn })
      const instance = await connector.getInstance()

      // The session empties at once, and each call waits for the end of the sign-out.
      const disconnecting = Array.from({ length: calls }, () =>
        disconnect(config),
      )
      await expect.poll(() => connector.getAccounts()).toEqual([])
      await signIn(instance as unknown as Parameters<typeof signIn>[0])
      release.resolve()
      await Promise.all(disconnecting)

      await expect.poll(() => getConnection(config).status).toBe('connected')
      expect(getConnection(config).addresses).toEqual(
        await connector.getAccounts(),
      )
      // The connection follows the session, so the next call ends both.
      await disconnect(config)
      expect({
        accounts: await connector.getAccounts(),
        status: getConnection(config).status,
      }).toMatchInlineSnapshot(`
        {
          "accounts": [],
          "status": "disconnected",
        }
      `)
    },
  )

  test('does not resume a session whose access key expired during disconnect', async () => {
    const release = Promise.withResolvers<void>()
    const reading = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const hold = new AbortController()
    const config = tabs({
      beforeRead: () => {
        if (!hold.signal.aborted) return
        reading.resolve()
        return resume.promise
      },
      plugins: [
        Plugin.from({
          hooks: { beforeSignOut: () => release.promise },
          id: 'hold',
        }),
      ],
    })()
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn })
    const instance = await connector.getInstance()
    const disconnecting = disconnect(config)
    await expect.poll(() => connector.getAccounts()).toEqual([])
    const accounts = instance as unknown as {
      dialog: {
        signIn: (options: { accessKey: { expiry: number } }) => Promise<unknown>
      }
    }
    await accounts.dialog.signIn({
      accessKey: { expiry: Math.floor(Date.now() / 1000) + 2 },
    })
    hold.abort()
    release.resolve()
    await reading.promise
    const events: string[] = []
    connector.emitter.on('connect', () => events.push('connect'))
    await expect
      .poll(() => instance.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')
    resume.resolve()
    await disconnecting
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(events).toMatchInlineSnapshot(`[]`)
    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  }, 10_000)

  test("keeps another wallet's connection after a sign-in during the sign-out of `disconnect`", async () => {
    const release = Promise.withResolvers<void>()
    const config = tabs({
      plugins: [
        Plugin.from({
          hooks: { beforeSignOut: () => release.promise },
          id: 'hold',
        }),
      ],
    })()
    const [connector, wallet] = config.connectors
    await connect(config, { connector: wallet! })
    await connect(config, { connector: connector!, signIn } as never)
    const instance = await connector!.getInstance()

    const disconnecting = disconnect(config, { connector: connector! })
    await expect.poll(() => connector!.getAccounts()).toEqual([])
    await signIn(instance as unknown as Parameters<typeof signIn>[0])
    release.resolve()
    await disconnecting
    // The connector reads wagmi's storage once before it connects.
    await config.storage!.getItem('store')

    expect(getConnection(config).connector?.id).toMatchInlineSnapshot(`"mock"`)
  })

  test("ends the connection of a sign-in during the sign-out of `disconnect` with its session, beside an app's own listeners", async () => {
    const release = Promise.withResolvers<void>()
    const config = tabs({
      plugins: [
        Plugin.from({
          hooks: { beforeSignOut: () => release.promise },
          id: 'hold',
        }),
      ],
    })()
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn })
    connector.emitter.on('change', () => {})
    connector.emitter.on('disconnect', () => {})
    const instance = await connector.getInstance()

    const disconnecting = disconnect(config)
    await expect.poll(() => connector.getAccounts()).toEqual([])
    await signIn(instance as unknown as Parameters<typeof signIn>[0])
    release.resolve()
    await disconnecting
    await expect.poll(() => getConnection(config).status).toBe('connected')
    await instance.switchChain({ chainId: tempo.id })
    const { chainId } = getConnection(config)
    await instance.signOut()

    expect(chainId).toMatchInlineSnapshot(`4217`)
    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  })

  test('ends the connection of a sign-in during the sign-out of `disconnect` with its session, beside another config that shares the connector', async () => {
    const release = Promise.withResolvers<void>()
    const config = tabs({
      plugins: [
        Plugin.from({
          hooks: { beforeSignOut: () => release.promise },
          id: 'hold',
        }),
      ],
    })()
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn })
    const other = createConfig({ chains, storage: null, transports })
    await connect(other, { connector })
    const instance = await connector.getInstance()

    const disconnecting = disconnect(config, { connector })
    await expect.poll(() => connector.getAccounts()).toEqual([])
    await signIn(instance as unknown as Parameters<typeof signIn>[0])
    release.resolve()
    await disconnecting
    await expect.poll(() => getConnection(config).status).toBe('connected')
    await instance.switchChain({ chainId: tempo.id })
    const { chainId } = getConnection(config)
    await instance.signOut()

    expect(chainId).toMatchInlineSnapshot(`4217`)
    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  })

  test("keeps another wallet's connection after a sign-in during the sign-out of `disconnect`, without a state in wagmi's storage", async () => {
    const release = Promise.withResolvers<void>()
    const reads: string[] = []
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [
            Test.dialog(),
            Plugin.from({
              hooks: { beforeSignOut: () => release.promise },
              id: 'hold',
            }),
          ],
          store: Store.memory(),
          url: 'http://127.0.0.1:9',
        }),
        mock({ accounts: ['0x0000000000000000000000000000000000000001'] }),
      ],
      storage: createStorage({
        storage: {
          getItem: (name) => {
            reads.push(name)
            return null
          },
          removeItem: () => {},
          setItem: () => {},
        },
      }),
      transports,
    })
    const [connector, wallet] = config.connectors
    await connect(config, { connector: wallet! })
    await connect(config, { connector: connector!, signIn } as never)
    const instance = await connector!.getInstance()

    const disconnecting = disconnect(config, { connector: connector! })
    await expect.poll(() => connector!.getAccounts()).toEqual([])
    await signIn(instance as unknown as Parameters<typeof signIn>[0])
    reads.length = 0
    release.resolve()
    await disconnecting
    await expect.poll(() => reads.includes('wagmi.store')).toBe(true)
    await config.storage!.getItem('store')

    expect(getConnection(config).connector?.id).toMatchInlineSnapshot(`"mock"`)
  })

  test("keeps wagmi disconnected after the connector's own `onDisconnect` beside a held session", async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    await connect(config, { connector, signIn })

    connector.onDisconnect()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
    expect(await connector.getAccounts()).toHaveLength(1)
  })

  test('emits one disconnect when two calls end the restored connection', async () => {
    const tab = tabs()
    const first = tab()
    await connect(first, { connector: first.connectors[0]!, signIn })
    const config = tab()
    await reconnect(config)
    const connector = config.connectors[0]!
    const events: string[] = []
    connector.emitter.on('disconnect', () => events.push('disconnect'))

    await Promise.all([disconnect(config), disconnect(config)])

    expect(events).toMatchInlineSnapshot(`
      [
        "disconnect",
      ]
    `)
    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  })

  test("disconnects at `reconnect` once another process's sign-out empties the shared `Store.file`", async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const path = Path.join(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
      'store.json',
    )
    await Store.file(path).setItem(
      key,
      await (await sessionStore()).getItem(key),
    )
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store: Store.file(path),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    const connector = config.connectors[0]!
    await reconnect(config)
    const before = getConnection(config).status

    // Another process on the file, such as a second run of a CLI, signs out.
    await Store.file(path).setItem(key, { state: {}, version: 0 })
    const authorized = await connector.isAuthorized()
    await reconnect(config)

    expect({
      accounts: await connector.getAccounts(),
      after: getConnection(config).status,
      authorized,
      before,
    }).toMatchInlineSnapshot(`
      {
        "accounts": [],
        "after": "disconnected",
        "authorized": false,
        "before": "connected",
      }
    `)
  })

  test('reads the shared `Store.file` once at `reconnect` with a held session', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const path = Path.join(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
      'store.json',
    )
    const file = Store.file(path)
    await file.setItem(key, await (await sessionStore()).getItem(key))
    const reads: string[] = []
    const store = Store.from({
      ...file,
      async getItem(name) {
        if (name === key) reads.push(name)
        return file.getItem(name)
      },
    })
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    reads.length = 0

    await reconnect(config)

    expect({
      reads: reads.length,
      status: getConnection(config).status,
    }).toMatchInlineSnapshot(`
      {
        "reads": 1,
        "status": "connected",
      }
    `)
  })

  test('reads a `Store.memory` no more at `reconnect` with a held session', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const memory = Store.memory()
    await memory.setItem(key, await (await sessionStore()).getItem(key))
    const reads: string[] = []
    const store = Store.from({
      ...memory,
      async getItem(name) {
        if (name === key) reads.push(name)
        return memory.getItem(name)
      },
    })
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    reads.length = 0

    await reconnect(config)

    expect({
      reads: reads.length,
      status: getConnection(config).status,
    }).toMatchInlineSnapshot(`
      {
        "reads": 0,
        "status": "connected",
      }
    `)
  })

  test('rejects at `reconnect` a session that another process signs out after an earlier load reads it', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const path = Path.join(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
      'store.json',
    )
    const file = Store.file(path)
    await file.setItem(key, await (await sessionStore()).getItem(key))
    const gate = Promise.withResolvers<void>()
    const read = Promise.withResolvers<void>()
    const store = Store.from({
      ...file,
      async getItem(name) {
        const value = await file.getItem(name)
        if (name !== key) return value
        read.resolve()
        await gate.promise
        return value
      },
    })
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    const instance = await config.connectors[0]!.getInstance()
    const load = instance.session.get()
    await read.promise
    await Store.file(path).removeItem(key)

    const reconnected = reconnect(config)
    gate.resolve()
    await Promise.all([load, reconnected])

    expect(getConnection(config).status).toMatchInlineSnapshot(`"disconnected"`)
  })

  test('reads the shared `Store.file` once at the first `reconnect` of a process', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const path = Path.join(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
      'store.json',
    )
    const file = Store.file(path)
    await file.setItem(key, await (await sessionStore()).getItem(key))
    const reads: string[] = []
    const store = Store.from({
      ...file,
      async getItem(name) {
        if (name === key) reads.push(name)
        return file.getItem(name)
      },
    })
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })

    await reconnect(config)

    expect({
      reads: reads.length,
      status: getConnection(config).status,
    }).toMatchInlineSnapshot(`
      {
        "reads": 1,
        "status": "connected",
      }
    `)
  })

  test('reads the shared `Store.file` once at the first `connect` of a process with a held session, also with `chainId`', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const path = Path.join(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
      'store.json',
    )
    const file = Store.file(path)
    await file.setItem(key, await (await sessionStore()).getItem(key))
    const reads: string[] = []
    const store = Store.from({
      ...file,
      async getItem(name) {
        if (name === key) reads.push(name)
        return file.getItem(name)
      },
    })
    async function connectOnce(chainId?: typeof tempo.id) {
      const config = createConfig({
        chains: [tempo],
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            store,
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports: {
          [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        },
      })
      reads.length = 0

      await connect(config, { chainId, connector: config.connectors[0]! })

      return {
        chainId: chainId ?? null,
        reads: reads.length,
        status: getConnection(config).status,
      }
    }

    const results = [await connectOnce(), await connectOnce(tempo.id)]

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "chainId": null,
          "reads": 1,
          "status": "connected",
        },
        {
          "chainId": 4217,
          "reads": 1,
          "status": "connected",
        },
      ]
    `)
  })

  test.each([
    { kind: 'refresh', succeeds: false },
    { kind: 'authorize', succeeds: true },
  ] as const)(
    'checks a $kind commit during sign-in over a held session',
    async ({ kind, succeeds }) => {
      let context: Plugin.Context
      const config = createConfig({
        chains,
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [
              email(),
              Plugin.from({
                id: 'capture',
                setup(value) {
                  context = value
                },
              }),
            ],
            store: await sessionStore(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports,
      })
      const connector = config.connectors[0]!

      const result = await connect(config, {
        accessKey: false,
        connector,
        signIn: async () => {
          const held = context.session.get()!
          if (!Session.tempoId(held))
            throw new Error('Expected a Tempo ID session.')
          await context.session
            .change(kind === 'refresh' ? { update: true } : { restore: true })
            .commit(Session.from({ ...held, accessToken: 'next-token' }))
        },
      }).catch((error: Error) => error.name)

      if (succeeds) expect(typeof result).toMatchInlineSnapshot(`"object"`)
      else expect(result).toMatchInlineSnapshot(`"wagmi.SignInIncompleteError"`)
    },
  )

  test.each([
    { kind: 'sign-in', legacy: false, requested: false },
    { kind: 'sign-in', legacy: false, requested: true },
    { kind: 'refresh', legacy: false, requested: false },
    { kind: 'sign-in', legacy: true, requested: false },
    { kind: 'sign-in', legacy: true, requested: true },
    { kind: 'refresh', legacy: true, requested: false },
    { kind: 'stale refresh', legacy: true, requested: false },
    { kind: 'ambiguous sign-in', legacy: true, requested: false },
  ] as const)(
    "checks a second instance's same-account $kind with requested permissions: $requested, legacy record: $legacy",
    async ({ kind, legacy, requested }) => {
      const requests: string[] = []
      const server = await serve((request, response) => {
        const path = recordRequest(requests, request)
        if (path === '/oauth2/token') return writeTokens(response, requests)
        return writeJson(response, 200, {})
      })
      onTestFinished(server.close)
      const options = {
        clientId: 'https://app.example.com',
        store: Store.memory(),
        url: server.url,
      }
      let writer!: Plugin.Context
      // The legacy session record contains the session but no grant identifier. An earlier release
      // saves each session with `setItem`.
      const legacyStore = Store.from({
        ...options.store,
        update: undefined,
        setItem(name, value, settings) {
          if (name === writer.session.name) {
            const { state, version } = value as {
              state: { session: unknown }
              version: number
            }
            return options.store.setItem(
              name,
              { state: { session: state.session }, version },
              settings,
            )
          }
          return options.store.setItem(name, value, settings)
        },
      })
      const other = Accounts.create({
        ...options,
        chain: tempo.id,
        plugins: [
          Plugin.from({
            id: 'capture',
            setup(context) {
              writer = context
            },
          }),
        ],
        store: legacy ? legacyStore : options.store,
      })
      const owner = Secp256k1.randomPrivateKey()
      const account = privateKeyToAccount(owner)
      const original = Session.from({
        accessKey: createAccessKey({
          chainId: tempo.id,
          owner,
        }),
        accessToken: 'access-token-0',
        address: account.address,
        challengeSignature: await account.signMessage({
          message: 'first challenge',
        }),
        expiresAt: Date.now() + 60000,
        refreshToken: 'refresh-token-0',
        user: { email: 'user@example.com', id: 'user_1' },
      })
      await writer.session.change().commit(original)
      if (kind === 'stale refresh') {
        // Both grants predate connect. The reader loads the stored grant. The writer keeps
        // its longer-lived grant when it reloads the record, which has no receipt time.
        await options.store.setItem(writer.session.name, {
          state: {
            session: {
              ...original,
              accessToken: 'reader-access',
              challengeSignature: await account.signMessage({
                message: 'reader challenge',
              }),
              expiresAt: original.expiresAt - 20000,
              refreshToken: 'reader-refresh',
            },
          },
          version: 0,
        })
      }

      const config = createConfig({
        chains,
        connectors: [tempoId({ ...options, plugins: [email()] })],
        transports,
      })
      const connector = config.connectors[0]!
      const result = await connect(config, {
        accessKey: requested
          ? { expiry: Math.floor(Date.now() / 1000) + 86400 }
          : false,
        connector,
        signIn: async (instance) => {
          if (kind === 'stale refresh') {
            expect(
              (await instance.session.get())?.accessToken,
            ).toMatchInlineSnapshot(`"reader-access"`)
            const refreshed = await other.session.refresh()
            expect(
              refreshed?.challengeSignature === original.challengeSignature,
            ).toMatchInlineSnapshot(`true`)
          } else if (kind === 'refresh') await other.session.refresh()
          else
            await writer.session.change().commit(
              Session.from({
                ...original,
                accessToken: 'access-token-1',
                challengeSignature:
                  kind === 'sign-in' && legacy
                    ? await account.signMessage({ message: 'second challenge' })
                    : original.challengeSignature,
                expiresAt: original.expiresAt + 60000,
                refreshToken: 'refresh-token-1',
              }),
            )
          await expect
            .poll(async () => (await instance.session.get())?.accessToken)
            .toMatch(/^access-token-1$/)
        },
      }).then(
        () => 'connected',
        (error: Error) => error.name,
      )

      const refreshes = requests.filter((entry) =>
        entry.startsWith('POST /oauth2/token'),
      ).length
      const status = getConnection(config).status
      if (kind === 'refresh' || kind === 'stale refresh')
        expect(refreshes).toMatchInlineSnapshot(`1`)
      else expect(refreshes).toMatchInlineSnapshot(`0`)
      if (legacy || kind !== 'sign-in') {
        expect(result).toMatchInlineSnapshot(`"wagmi.SignInIncompleteError"`)
        expect(status).toMatchInlineSnapshot(`"disconnected"`)
      } else if (requested) {
        expect(result).toMatchInlineSnapshot(`"Accounts.SupersededError"`)
        expect(status).toMatchInlineSnapshot(`"disconnected"`)
      } else {
        expect(result).toMatchInlineSnapshot(`"connected"`)
        expect(status).toMatchInlineSnapshot(`"connected"`)
      }
    },
  )

  test('keeps the requested local grant when another chain refreshes it during connect', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const path = recordRequest(requests, request)
      if (path === '/oauth2/token') return writeTokens(response, requests)
      return writeJson(response, 404, {})
    })
    onTestFinished(server.close)
    const options = {
      clientId: 'https://app.example.com',
      store: Store.memory(),
      url: server.url,
    }
    const keys = [tempo, tempoModerato].map(({ id }) =>
      createAccessKey({ chainId: id, owner: Secp256k1.randomPrivateKey() }),
    )
    let writer!: Plugin.Context
    const config = createConfig({
      chains,
      connectors: [
        tempoId({
          ...options,
          plugins: [
            Plugin.from({
              id: 'capture',
              setup(context) {
                writer = context
              },
            }),
          ],
        }),
      ],
      transports,
    })

    const result = await connect(config, {
      accessKey: { expiry: Math.floor(Date.now() / 1000) + 3600 },
      connector: config.connectors[0]!,
      signIn: async (instance) => {
        await writer.session.change().commit(
          Session.from({
            accessKey: keys[0]!,
            accessKeys: [keys[1]!],
            accessToken: 'access-token-0',
            expiresAt: Date.now() + 60000,
            refreshToken: 'refresh-token-0',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        )
        const other = Accounts.create({
          ...options,
          chain: tempo.id,
          chains: [tempo.id, tempoModerato.id],
        })
        await other.switchChain({ chainId: tempoModerato.id })
        const refreshed = await other.session.refresh()
        expect(
          refreshed?.accessKey?.account === keys[1]!.account,
        ).toMatchInlineSnapshot(`true`)
        await expect
          .poll(async () => (await instance.session.get())?.accessToken)
          .toMatch(/^access-token-1$/)
      },
    })

    expect(result.accounts.length).toMatchInlineSnapshot(`1`)
    expect(result.accounts[0] === keys[0]!.account).toMatchInlineSnapshot(
      `true`,
    )
  })

  test('throws `Accounts.SupersededError` from `connect` when a sign-out ends the session that its sign-in set', async () => {
    const holder: { context?: Plugin.Context } = {}
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [
            Plugin.from({
              id: 'capture',
              setup(context) {
                holder.context = context
              },
            }),
          ],
          store: Store.memory(),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    const connector = config.connectors[0]!
    const owner = Secp256k1.randomPrivateKey()
    const session = Session.from({
      accessKey: createAccessKey({ chainId: tempo.id, owner }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    // The sign-in sets its session, and a sign-out ends it before `connect` returns.
    const error = await connect(config, {
      connector,
      signIn: async (instance) => {
        await holder.context!.session.change().commit(session)
        await instance.signOut()
      },
    }).catch((error: Error) => error.name)

    expect({ error, status: getConnection(config).status })
      .toMatchInlineSnapshot(`
        {
          "error": "Accounts.SupersededError",
          "status": "disconnected",
        }
      `)
  })

  test('rejects a call that names the connected account by address once the session ends', async () => {
    const store = await sessionStore()
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      // A closed port: a call that reaches the RPC rejects.
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const { address } = getConnection(config)
    const connector = config.connectors[0]!
    const client = await connector.getClient!()
    await (await connector.getInstance()).signOut()

    const error = await (
      client as unknown as {
        signMessage: (parameters: unknown) => Promise<unknown>
      }
    )
      .signMessage({ account: address!, message: 'hello' })
      .catch((error: Error) => error.name)

    expect(error).toMatchInlineSnapshot(`"Accounts.SignedOutError"`)
  })

  test("refuses a wallet request of the provider with code 4100 for a value that is no address in the address's position", async () => {
    const store = await sessionStore()
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      // A closed port: a call that reaches the RPC rejects.
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const { address } = getConnection(config)
    const provider = await config.connectors[0]!.getProvider()
    const refusal = (request: Promise<unknown>) =>
      request.then(
        () => 'resolved',
        (error: Error & { code?: number }) => `${error.name} ${error.code}`,
      )

    const refusals = [
      // The parameters in the order of `eth_sign`: the message is in the address's position.
      await refusal(
        provider.request({
          method: 'personal_sign',
          params: [address!, '0x68656c6c6f'],
        }),
      ),
      await refusal(
        provider.request({
          method: 'eth_sendTransaction',
          params: [
            {
              from: '0x1234',
              to: '0x0000000000000000000000000000000000000001',
            },
          ],
        } as never),
      ),
      await refusal(
        provider.request({
          method: 'eth_signTypedData_v4',
          params: ['hello', '{}'],
        } as never),
      ),
    ]

    expect(refusals).toMatchInlineSnapshot(`
      [
        "Provider.UnauthorizedError 4100",
        "Provider.UnauthorizedError 4100",
        "Provider.UnauthorizedError 4100",
      ]
    `)
  })

  test("disconnects at the access key's expiry, as the session's status signs out, and once", async () => {
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store: await sessionStore({ expiresIn: 2 }),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const connector = config.connectors[0]!
    const instance = await connector.getInstance()
    const provider = (await connector.getProvider()) as {
      on: (event: 'disconnect', listener: () => void) => void
    }
    const events: string[] = []
    config.subscribe(
      (state) => state.status,
      (status) => events.push(`wagmi:${status}`),
    )
    instance.session.status.subscribe((status) =>
      events.push(`session:${status.status}`),
    )
    provider.on('disconnect', () => events.push('provider:disconnect'))

    await expect
      .poll(() => instance.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')
    const expired = getConnection(config).status
    // A later read empties the expired session, and ends nothing again.
    events.push('read')
    const accounts = await connector.getAccounts()

    expect({
      accounts,
      events,
      expired,
      status: getConnection(config).status,
    }).toMatchInlineSnapshot(`
      {
        "accounts": [],
        "events": [
          "wagmi:disconnected",
          "provider:disconnect",
          "session:signedOut",
          "read",
        ],
        "expired": "disconnected",
        "status": "disconnected",
      }
    `)
  }, 10_000)

  /**
   * Returns a wagmi config whose session's access key expires in 2 seconds, and the events of wagmi,
   * the session's status, and the provider after the expiry. With `observe`, the app listens to the
   * connector's `connect` before the expiry.
   */
  async function expiring(options: {
    observe?: boolean
    owner: `0x${string}`
  }) {
    const store = await sessionStore({ expiresIn: 2, owner: options.owner })
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const connector = config.connectors[0]!
    if (options.observe) connector.emitter.on('connect', () => {})
    const instance = await connector.getInstance()
    const provider = (await connector.getProvider()) as {
      on: (
        event: 'accountsChanged' | 'disconnect',
        listener: () => void,
      ) => void
    }
    await expect
      .poll(() => instance.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')
    const events: string[] = []
    config.subscribe(
      (state) => state.status,
      (status) => events.push(`wagmi:${status}`),
    )
    provider.on('accountsChanged', () =>
      events.push('provider:accountsChanged'),
    )
    provider.on('disconnect', () => events.push('provider:disconnect'))
    return { config, connector, events, instance, store }
  }

  test("connects again when the same account's valid session replaces the expired one after a read emptied it", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const { config, connector, events, store } = await expiring({ owner })
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const named = await connector.getProvider({ chainId: tempo.id })
    const changes: string[] = []
    named.on('accountsChanged', (accounts) => changes.push(...accounts))
    const emptied = await connector.getAccounts()

    // Another tab saves a valid session of the same account, which a later read adopts.
    await store.setItem(key, await (await sessionStore({ owner })).getItem(key))
    const accounts = await connector.getAccounts()

    await expect.poll(() => getConnection(config).status).toBe('connected')
    await expect
      .poll(() => changes)
      .toEqual(accounts.map((address) => Address.checksum(address)))
    expect({
      accounts: accounts.length,
      emptied: emptied.length,
      events,
    }).toMatchInlineSnapshot(`
      {
        "accounts": 1,
        "emptied": 0,
        "events": [
          "provider:accountsChanged",
          "wagmi:connected",
        ],
      }
    `)
  }, 10_000)

  test("connects again when the same account's valid session replaces the expired one, with an app's connect listener", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const { config, connector, store } = await expiring({
      observe: true,
      owner,
    })
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const expired = getConnection(config).status

    // Another tab saves a valid session of the same account, which a later read adopts.
    await store.setItem(key, await (await sessionStore({ owner })).getItem(key))
    await connector.getAccounts()

    await expect.poll(() => getConnection(config).status).toBe('connected')
    expect(expired).toMatchInlineSnapshot(`"disconnected"`)
  }, 10_000)

  test("connects a sign-in of the instance after its sign-out ended the connection of wagmi's connect, with an app's connect listener", async () => {
    const config = tabs()()
    const connector = config.connectors[0]!
    connector.emitter.on('connect', () => {})
    await connect(config, { connector, signIn } as never)
    const instance = (await connector.getInstance()) as unknown as {
      dialog: { signIn: () => Promise<unknown> }
      signOut: () => Promise<void>
    }
    await instance.signOut()
    const ended = getConnection(config).status

    await instance.dialog.signIn()

    await expect.poll(() => getConnection(config).status).toBe('connected')
    expect(ended).toMatchInlineSnapshot(`"disconnected"`)
  })

  test('disconnects once at the expiry when a renewal fails before a read empties the expired session', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const path = Path.join(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
      'store.json',
    )
    await Store.file(path).setItem(
      key,
      await (await sessionStore({ expiresIn: 2 })).getItem(key),
    )
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store: Store.file(path),
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const connector = config.connectors[0]!
    const instance = await connector.getInstance()
    const provider = (await connector.getProvider()) as {
      on: (event: 'disconnect', listener: () => void) => void
    }
    const events: string[] = []
    provider.on('disconnect', () => events.push('provider:disconnect'))
    await expect
      .poll(() => instance.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')
    const saved = await Fs.readFile(path, 'utf8')

    // Another process leaves the file without an object, so the renewal's read of the session rejects.
    await Fs.writeFile(path, 'null')
    const renewal = await instance.session.get({ reauthorize: true }).then(
      () => 'resolved',
      (error: Error) => error.name,
    )
    await Fs.writeFile(path, saved)
    events.push('read')
    await connector.getAccounts()

    expect({ events, renewal }).toMatchInlineSnapshot(`
      {
        "events": [
          "provider:disconnect",
          "read",
        ],
        "renewal": "Store.InvalidFileError",
      }
    `)
  }, 10_000)

  test("connects again when the same account's valid session replaces the expired one", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const { config, connector, events, store } = await expiring({ owner })
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'

    // Another tab saves a valid session of the same account, which a read adopts.
    await store.setItem(key, await (await sessionStore({ owner })).getItem(key))
    const accounts = await connector.getAccounts()

    await expect.poll(() => getConnection(config).status).toBe('connected')
    expect({ accounts: accounts.length, events }).toMatchInlineSnapshot(`
      {
        "accounts": 1,
        "events": [
          "provider:accountsChanged",
          "wagmi:connected",
        ],
      }
    `)
  }, 10_000)

  test('keeps wagmi connected while an authorization runs across the expiry, and disconnects once when it fails', async () => {
    // A server that holds each request open until the test drops its connection.
    const held: Net.Socket[] = []
    const server = Http.createServer((request) => held.push(request.socket))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
    // A first-party app authorizes headlessly, so its authorization waits for the request.
    const store = await sessionStore({ expiresIn: 2 })
    await store.setItem(
      `tempo-id:session:["${url}","client_1",4217]`,
      await store.getItem(
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      ),
    )
    const config = createConfig({
      chains: [tempo],
      connectors: [tempoId({ clientId: 'client_1', store, url })],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    const connector = config.connectors[0]!
    const instance = await connector.getInstance()
    const provider = (await connector.getProvider()) as {
      on: (event: 'disconnect', listener: () => void) => void
    }
    const events: string[] = []
    provider.on('disconnect', () => events.push('provider:disconnect'))

    const authorization = instance.authorize().then(
      () => undefined,
      (error: Error) => error.name,
    )
    await expect
      .poll(
        () =>
          InternalSession.machines.expired(
            instance.session.actor!.getSnapshot(),
          ),
        { timeout: 5_000 },
      )
      .toBe(true)
    const during = getConnection(config).status
    for (const socket of held) socket.destroy()
    const error = await authorization
    server.close()

    expect({
      after: getConnection(config).status,
      during,
      error,
      events,
    }).toMatchInlineSnapshot(`
      {
        "after": "disconnected",
        "during": "connected",
        "error": "Accounts.RequestError",
        "events": [
          "provider:disconnect",
        ],
      }
    `)
  }, 10_000)

  test('disconnects once when a renewal after the expiry fails', async () => {
    const { events, instance } = await expiring({
      owner: Secp256k1.randomPrivateKey(),
    })

    const error = await instance.authorize().then(
      () => undefined,
      (error: Error) => error.name,
    )

    expect({ error, events }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.RequestError",
        "events": [],
      }
    `)
  }, 10_000)

  test('reads a shared store once at each reconnect after one emptied the expired session, and connects the sign-in of another process', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const memory = await sessionStore({ expiresIn: 2, owner })
    // A store that processes share, such as `Store.redis`, tells the instance of no change.
    let reads = 0
    const store = Store.from({
      getItem(name) {
        if (name === key) reads += 1
        return memory.getItem(name)
      },
      removeItem: (name) => memory.removeItem(name),
      setItem: (name, value, options) => memory.setItem(name, value, options),
    })
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    await reconnect(config)
    await expect
      .poll(() => getConnection(config).status, { timeout: 5_000 })
      .toBe('disconnected')
    /** Reconnects, and returns wagmi's status and the reads of the session. */
    async function measure() {
      reads = 0
      await reconnect(config)
      return { reads, status: getConnection(config).status }
    }

    const emptying = await measure()
    const emptied = await measure()
    // Another process signs the user in.
    await memory.setItem(
      key,
      await (await sessionStore({ owner })).getItem(key),
    )
    const signedIn = await measure()

    expect({ emptied, emptying, signedIn }).toMatchInlineSnapshot(`
      {
        "emptied": {
          "reads": 1,
          "status": "disconnected",
        },
        "emptying": {
          "reads": 2,
          "status": "disconnected",
        },
        "signedIn": {
          "reads": 1,
          "status": "connected",
        },
      }
    `)
  }, 10_000)

  test("disconnects at a page's `reconnect` with no authorization request for an expired access key that only a passkey signed, and requests the renewal of one that another owner signed, or beside a handoff state", async () => {
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import { createConfig, getConnection, http, reconnect } from '@wagmi/core'",
          "import { Address, Secp256k1 } from 'ox'",
          "import { KeyAuthorization, SignatureEnvelope } from 'ox/tempo'",
          "import { tempo } from 'viem/tempo/chains'",
          "import * as Session from '../Session.ts'",
          "import * as Store from '../Store.ts'",
          "import { tempoId } from './index.ts'",
          "const url = 'https://id.tempo.xyz'",
          // The signature of a passkey, whose authenticator data holds the relying party's hash, the
          // flags, and the counter.
          "const passkey = SignatureEnvelope.from({ metadata: { authenticatorData: '0x' + '00'.repeat(32) + '0500000000', clientDataJSON: '{\"type\":\"webauthn.get\"}' }, publicKey: { prefix: 4, x: 1n, y: 1n }, signature: { r: 1n, s: 1n }, type: 'webAuthn' })",
          // Reconnects wagmi on a page whose store holds a session with an expired access key.
          'async function load(options) {',
          "  globalThis.document = { cookie: options.cookie ?? '' }",
          '  const owner = Secp256k1.randomPrivateKey()',
          '  const privateKey = Secp256k1.randomPrivateKey()',
          "  const authorization = KeyAuthorization.from({ address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })), chainId: BigInt(tempo.id), expiry: 1, type: 'secp256k1' })",
          '  const signature = options.signature ?? Secp256k1.sign({ payload: KeyAuthorization.getSignPayload(authorization), privateKey: owner })',
          '  const accessKey = { account: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: owner })), chainId: tempo.id, keyAuthorization: KeyAuthorization.toRpc(KeyAuthorization.from(authorization, { signature })), lifetime: 3600, privateKey }',
          '  const store = Store.memory()',
          "  await store.setItem('tempo-id:session:' + JSON.stringify([url, 'tempo-wallet', tempo.id]), { state: { session: Session.from({ accessKey, accessToken: 'access-token', expiresAt: Date.now() + 3600000, user: { email: 'user@example.com', id: 'user_1' } }) }, version: 0 })",
          '  const requests = []',
          '  const fetch = async (input) => {',
          '    requests.push(new URL(String(input)).pathname)',
          "    return Response.json({ error: 'interaction_required', error_description: 'Sign in again.', reason: 'webauthn_required' }, { status: 403 })",
          '  }',
          "  const connector = tempoId({ ...(options.accessKey ? { accessKey: options.accessKey } : {}), clientId: 'tempo-wallet', fetch, redirectUri: 'https://app.example/', store, url })",
          '  const config = createConfig({ chains: [tempo], connectors: [connector], transports: { [tempo.id]: http() } })',
          '  await reconnect(config)',
          '  return { requests, status: getConnection(config).status }',
          '}',
          "const accessKey = () => ({ expiry: '1d', limits: [{ limit: '10', token: 'ousd' }] })",
          'const another = await load({})',
          "const handoff = await load({ cookie: '__Host-tempo-id-login.0=' + 'a'.repeat(43), signature: passkey })",
          'const named = await load({ signature: passkey })',
          'const option = await load({ accessKey, signature: passkey })',
          'console.log(JSON.stringify({ another, handoff, named, option }))',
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
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "another": {
          "requests": [
            "/v1/authorize",
          ],
          "status": "disconnected",
        },
        "handoff": {
          "requests": [
            "/v1/authorize",
          ],
          "status": "disconnected",
        },
        "named": {
          "requests": [],
          "status": "disconnected",
        },
        "option": {
          "requests": [],
          "status": "disconnected",
        },
      }
    `)
  }, 20_000)

  test('disconnects once when a renewal fails after a read emptied the expired session', async () => {
    const { connector, events, instance } = await expiring({
      owner: Secp256k1.randomPrivateKey(),
    })
    connector.emitter.on('disconnect', () => events.push('disconnect'))
    const emptied = await connector.getAccounts()

    const error = await instance.authorize().then(
      () => undefined,
      (error: Error) => error.name,
    )

    expect({ emptied, error, events }).toMatchInlineSnapshot(`
      {
        "emptied": [],
        "error": "Accounts.RequestError",
        "events": [],
      }
    `)
  }, 10_000)

  test('refreshes once when Tempo ID refuses the live access token of the Tempo Account read at `connect`, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (request.headers.authorization === 'Bearer access-token-0')
        return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })

      const result = await config.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('throws the second refusal when Tempo ID also refuses the refreshed access token of the Tempo Account read, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      if (requests.length > 8) return request.socket.destroy()
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (pathname === '/v1/account') return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })

      const result = await config.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({
        requests,
        result:
          result instanceof Accounts.RequestError ? result.reason : result,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": "invalid_token",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('throws the second refusal when Tempo ID refuses a refreshed access token of the Tempo Account read that expires earlier, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      if (requests.length > 8) return request.socket.destroy()
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token')
        return writeTokens(response, requests, { expiresIn: 1800 })
      if (pathname === '/v1/account') return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, {
        expiresAt: Date.now() + 60 * 60 * 1000,
        url: server.url,
      })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })

      const result = await config.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({
        requests,
        result:
          result instanceof Accounts.RequestError ? result.reason : result,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": "invalid_token",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('throws the failure of the refresh after a refused Tempo Account read that keeps the session, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token')
        return writeJson(response, 401, { error: 'invalid_client' })
      if (pathname === '/v1/account') return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })

      const result = await config.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({
        requests,
        result: result instanceof Accounts.RequestError ? result.code : result,
      }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
          ],
          "result": "invalid_client",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('ends an account read without a response after 25 seconds at `connect`, whose next call reads the account again, on a local chain', async () => {
    const requests: string[] = []
    // The first read receives no response, as on a stalled network.
    const server = await serve((request, response) => {
      recordRequest(requests, request)
      if (requests.length > 1) writeTempoAccount(response)
    })
    onTestFinished(server.close)
    const store = Store.memory()
    await saveSession(store, { url: server.url })
    const config = createConfig({
      chains: [tempoLocalnet],
      connectors: [
        tempoId({
          clientId: 'client_1',
          store,
          url: server.url,
        }),
      ],
      transports: { [tempoLocalnet.id]: http() },
    })
    const connector = config.connectors[0]!

    const stalled = await Promise.race([
      connect(config, { connector }).catch(
        (error: Accounts.RequestError) => error,
      ),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 30_000)),
    ])
    const status = getConnection(config).status
    const retried = await Promise.race([
      connect(config, { connector }).then((result) => result.accounts),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 1_000)),
    ])

    expect({
      code: stalled instanceof Accounts.RequestError ? stalled.code : stalled,
      requests: requests.length,
      retried,
      status,
      statusCode:
        stalled instanceof Accounts.RequestError ? stalled.status : undefined,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "requests": 2,
        "retried": [
          "0x000000000000000000000000000000000000dEaD",
        ],
        "status": "disconnected",
        "statusCode": 0,
      }
    `)
  }, 40_000)

  test('throws the refusal of a session that a refresh after a refused Tempo Account read issued in another instance on the store, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      if (requests.length > 8) return request.socket.destroy()
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (pathname === '/v1/account') return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      // Each config holds its own instance on the store, as each tab does.
      const configs = [0, 1].map(() =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({
              clientId: 'client_1',
              store,
              url: server.url,
            }),
          ],
          transports: { [tempoLocalnet.id]: http() },
        }),
      )

      const results = []
      for (const config of configs)
        results.push(
          await config.connectors[0]!.connect().catch((error: unknown) =>
            error instanceof Accounts.RequestError ? error.reason : error,
          ),
        )

      expect({ requests, results }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-1",
          ],
          "results": [
            "invalid_token",
            "invalid_token",
          ],
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('refreshes once when Tempo ID refuses the live access token of the Tempo Account read on another configured chain within the window of a recovery, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      return writeRefusal(response)
    })
    try {
      const store = Store.memory()
      const sessions = [
        ['access-token-a', 1337, 30],
        ['access-token-b', tempoModerato.id, 40],
      ] as const
      await Promise.all(
        sessions.map(([accessToken, chainId, minutes]) =>
          store.setItem(sessionKey(server.url, chainId), {
            state: {
              session: Session.from({
                accessToken,
                expiresAt: Date.now() + minutes * 60 * 1000,
                refreshToken: `refresh-${accessToken}`,
                user: { email: 'user@example.com', id: 'user_1' },
              }),
            },
            version: 0,
          }),
        ),
      )
      // Each config holds its own instance on the store, with its own configured chain.
      const connector = () =>
        tempoId({
          clientId: 'client_1',
          store,
          url: server.url,
        })
      const configs = [
        createConfig({
          chains: [tempoLocalnet],
          connectors: [connector()],
          transports: { [tempoLocalnet.id]: http() },
        }),
        createConfig({
          chains: [tempoModerato],
          connectors: [connector()],
          transports: { [tempoModerato.id]: http() },
        }),
      ]

      const results = []
      for (const config of configs)
        results.push(
          await config.connectors[0]!.connect().catch((error: unknown) =>
            error instanceof Accounts.RequestError ? error.reason : error,
          ),
        )

      expect({ requests, results }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-a",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-b",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-2",
          ],
          "results": [
            "invalid_token",
            "invalid_token",
          ],
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('reads the Tempo Account with a refreshed access token that expires within 5 seconds after a refused read, and refreshes once, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token')
        return writeTokens(response, requests, { expiresIn: 3 })
      if (request.headers.authorization === 'Bearer access-token-0')
        return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })

      const result = await config.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('refreshes the expired access token of a session that a refresh after a refused Tempo Account read issued, when a later connect reads its Tempo Account, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      const authorization = request.headers.authorization
      if (pathname === '/oauth2/token') {
        const index = requests.filter((entry) =>
          entry.startsWith('POST /oauth2/token'),
        ).length
        return writeTokens(response, requests, {
          expiresIn: index === 1 ? 1 : undefined,
        })
      }
      if (authorization === 'Bearer access-token-0')
        return writeRefusal(response)
      if (authorization === 'Bearer access-token-1') {
        const reads = requests.filter(
          (entry) => entry === 'GET /v1/account Bearer access-token-1',
        ).length
        if (reads === 1) return request.socket.destroy()
        return writeRefusal(response)
      }
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })
      const connector = config.connectors[0]!
      const settle = (error: unknown) =>
        error instanceof Accounts.RequestError
          ? (error.reason ?? error.message)
          : String(error)

      const first = await connector.connect().catch(settle)
      const expiresAt = Date.now() + 1_000
      await expect
        .poll(() => Date.now() > expiresAt, { interval: 100, timeout: 3_000 })
        .toBe(true)
      const second = await connector.connect().catch(settle)

      expect({ first, requests, second }).toMatchInlineSnapshot(`
        {
          "first": "The account read received no response. Check the connection, and read the account again.",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-2",
          ],
          "second": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('throws the refusal of a session that another instance on the store saved after a refresh after a refused read, also with the expiry of the refused session, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token')
        return writeTokens(response, requests, { expiresIn: 1800 })
      return writeRefusal(response)
    })
    try {
      const memory = Store.memory()
      const store = Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      })
      const expiresAt = Date.now() + 30 * 60 * 1000
      await saveSession(store, { expiresAt, url: server.url })
      // Each config holds its own instance on the store, as each tab does.
      const configs = [0, 1].map(() =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({
              clientId: 'client_1',
              store,
              url: server.url,
            }),
          ],
          transports: { [tempoLocalnet.id]: http() },
        }),
      )

      const first = await configs[0]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      // Another context's refresh rotates the recovered session again within the window.
      const other = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        store,
        url: server.url,
      })
      await other.session.refresh()
      const second = await configs[1]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )

      expect({ requests, results: [first, second] }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-2",
          ],
          "results": [
            "invalid_token",
            "invalid_token",
          ],
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('refreshes once after a refused Tempo Account read of an independent later sign-in within the window of a recovery, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (request.headers.authorization === 'Bearer access-token-2')
        return writeTempoAccount(response)
      return writeRefusal(response)
    })
    try {
      const memory = Store.memory()
      const store = Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      })
      await saveSession(store, { url: server.url })
      const configs = [0, 1].map(() =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({
              clientId: 'client_1',
              store,
              url: server.url,
            }),
          ],
          transports: { [tempoLocalnet.id]: http() },
        }),
      )

      const first = await configs[0]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      // An independent later sign-in saves a new refresh token outside the earlier rotation lineage.
      await saveSession(store, { index: 9, url: server.url })
      const second = await configs[1]!.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({ first, requests, second }).toMatchInlineSnapshot(`
        {
          "first": "invalid_token",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-9",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-2",
          ],
          "second": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('refreshes once after a refused Tempo Account read when the record of a recovery on the store is dated after the read, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (request.headers.authorization === 'Bearer access-token-0')
        return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      // A context whose clock runs ahead, or a clock that stepped backward, dated the record later
      // than the read.
      await store.setItem(`${sessionKey(server.url)}:recovery`, {
        at: Date.now() + 10 * 60 * 1000,
        refreshToken: Hash.sha256(Bytes.fromString('refresh-token-0'), {
          as: 'Hex',
        }),
        refused: '0x00',
      })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })

      const result = await config.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('sends no refresh after a refused Tempo Account read when the store fails the record of the recovery, and refreshes once when the record is lost, on a local chain', async () => {
    const cases = {
      lost: { getItem: false, setItem: 'lost' },
      'read fails': { getItem: true, setItem: 'kept' },
      'write fails': { getItem: false, setItem: 'fails' },
    } as const

    const entries = await Promise.all(
      Object.entries(cases).map(async ([name, failures]) => {
        const requests: string[] = []
        const server = await serve((request, response) => {
          const pathname = recordRequest(requests, request)
          if (pathname === '/oauth2/token')
            return writeTokens(response, requests)
          return writeRefusal(response)
        })
        try {
          const memory = Store.memory()
          await saveSession(memory, { url: server.url })
          // The store fails, or drops, each operation on the record of the recovery, as after its
          // expiry.
          const store = Store.from({
            async getItem(key) {
              if (failures.getItem && key.endsWith(':recovery'))
                throw new Error('The read failed.')
              return memory.getItem(key)
            },
            removeItem: (key) => memory.removeItem(key),
            async setItem(key, value, options) {
              if (!key.endsWith(':recovery') || failures.setItem === 'kept')
                return memory.setItem(key, value, options)
              if (failures.setItem === 'fails')
                throw new Error('The write failed.')
            },
          })
          const config = createConfig({
            chains: [tempoLocalnet],
            connectors: [
              tempoId({
                clientId: 'client_1',
                store,
                url: server.url,
              }),
            ],
            transports: { [tempoLocalnet.id]: http() },
          })

          const result = await config.connectors[0]!.connect().catch(
            (error: Accounts.RequestError) => error.reason,
          )
          return [name, { requests, result }] as const
        } finally {
          await server.close()
        }
      }),
    )

    expect(Object.fromEntries(entries)).toMatchInlineSnapshot(`
      {
        "lost": {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": "invalid_token",
        },
        "read fails": {
          "requests": [
            "GET /v1/account Bearer access-token-0",
          ],
          "result": "invalid_token",
        },
        "write fails": {
          "requests": [
            "GET /v1/account Bearer access-token-0",
          ],
          "result": "invalid_token",
        },
      }
    `)
  })

  test('keeps recovery for a session whose stored tokens another tab rotated before a refused Tempo Account read refreshes, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (request.headers.authorization === 'Bearer access-token-1')
        return writeTempoAccount(response)
      return writeRefusal(response)
    })
    try {
      const memory = Store.memory()
      await saveSession(memory, { url: server.url })
      let rotated = false
      const store = Store.from({
        async getItem(key) {
          // Another tab rotates and saves newer tokens while this read loads the recovery record,
          // so this read's refresh adopts them without sending a request.
          if (!rotated && key.endsWith(':recovery')) {
            rotated = true
            await memory.setItem(`${sessionKey(server.url)}:rotated`, [
              {
                at: Date.now(),
                from: Hash.sha256(Bytes.fromString('refresh-token-0'), {
                  as: 'Hex',
                }),
                to: 'refresh-token-9',
              },
            ])
            await saveSession(memory, { index: 9, url: server.url })
          }
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })

      const result = await config.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "GET /v1/account Bearer access-token-9",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('loads only the stored chain on `getChainId` and `eth_chainId`, and throws `UserRejectedRequestError` from `connect` with `chainId` on a denied restore', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const memory = Store.memory()
    await memory.setItem(`${key}:chain`, tempoModerato.id)
    const reads: string[] = []
    const store = Store.from({
      async getItem(name) {
        reads.push(name === key ? 'session' : name.slice(key.length))
        return memory.getItem(name)
      },
      removeItem: (name) => memory.removeItem(name),
      setItem: (name, value, options) => memory.setItem(name, value, options),
    })
    let restores = 0
    const config = createConfig({
      chains: [tempo, tempoModerato],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [
            Plugin.from({
              hooks: {
                restore() {
                  restores += 1
                  if (restores > 1) return Promise.resolve()
                  return Promise.reject(
                    new Accounts.RequestError({
                      code: 'access_denied',
                      message: 'User denied access',
                      status: 0,
                    }),
                  )
                },
              },
              id: 'callback',
            }),
          ],
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: {
        [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        [tempoModerato.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
      },
    })
    const connector = config.connectors[0]!
    const provider = await connector.getProvider()

    const chainId = await connector
      .getChainId()
      .catch((error: Error) => error.name)
    const rpcChainId = await provider.request({ method: 'eth_chainId' })
    const readsBeforeConnect = [...reads]
    const restoresBeforeConnect = restores
    const denied = await connect(config, {
      chainId: tempo.id,
      connector,
    }).catch((error: Error & { cause?: unknown; code?: unknown }) => ({
      cause:
        error.cause instanceof Accounts.RequestError ? error.cause.code : null,
      code: error.code ?? null,
      name: error.name,
    }))

    expect({
      chainAfter: await connector.getChainId(),
      chainId,
      denied,
      readsBeforeConnect,
      restores,
      restoresBeforeConnect,
      rpcChainId,
      status: getConnection(config).status,
    }).toMatchInlineSnapshot(`
      {
        "chainAfter": 42431,
        "chainId": 42431,
        "denied": {
          "cause": "access_denied",
          "code": 4001,
          "name": "UserRejectedRequestError",
        },
        "readsBeforeConnect": [
          ":chain",
        ],
        "restores": 1,
        "restoresBeforeConnect": 0,
        "rpcChainId": "0xa5bf",
        "status": "disconnected",
      }
    `)
  })

  test('emits the refusal of a redirect as the `error` of the connector at `reconnect`, once, and stays disconnected', async () => {
    const refused = async (error: Accounts.RequestError) => {
      let restores = 0
      const config = createConfig({
        chains: [tempo],
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [
              // As the callback of `redirect`, only the first restore throws the refusal.
              Plugin.from({
                hooks: {
                  restore() {
                    restores += 1
                    if (restores > 1) return Promise.resolve()
                    return Promise.reject(error)
                  },
                },
                id: 'callback',
              }),
            ],
            store: Store.memory(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports: { [tempo.id]: http('http://127.0.0.1:9') },
      })
      const errors: unknown[] = []
      config.connectors[0]!.emitter.on('error', (event) => {
        const { cause } = event.error
        errors.push({
          name: event.error.name,
          reason: (cause instanceof Accounts.RequestError
            ? cause
            : (event.error as Accounts.RequestError)
          ).reason,
        })
      })
      await reconnect(config)
      await reconnect(config)
      return { errors, status: getConnection(config).status }
    }

    expect({
      denied: await refused(
        new Accounts.RequestError({
          code: 'access_denied',
          message: 'User denied access',
          status: 0,
        }),
      ),
      organization: await refused(
        new Accounts.RequestError({
          code: 'access_denied',
          message: 'The user is not a member of the organization',
          reason: 'organization_membership_required',
          status: 0,
        }),
      ),
    }).toMatchInlineSnapshot(`
      {
        "denied": {
          "errors": [
            {
              "name": "UserRejectedRequestError",
              "reason": undefined,
            },
          ],
          "status": "disconnected",
        },
        "organization": {
          "errors": [
            {
              "name": "Accounts.RequestError",
              "reason": "organization_membership_required",
            },
          ],
          "status": "disconnected",
        },
      }
    `)
  })

  test('emits the failure of the Tempo Account read at `reconnect` as the `error` of the connector, and connects at the next `reconnect`, on a local chain', async () => {
    const run = async (
      refuse: (response: Http.ServerResponse) => void,
      options: {
        reject?: boolean | undefined
        signOut?: boolean | undefined
      } = {},
    ) => {
      let answered = false
      let rejecting = false
      const server = await serve(async (request, response) => {
        if (request.url?.startsWith('/oauth2/revoke')) return response.end()
        if (answered) return writeTempoAccount(response)
        answered = true
        // A sign-out during the read ends it, which is no failure of the read.
        if (options.signOut) await instance.signOut()
        // The store rejects the save of the account with a value that is no `Error`.
        rejecting = !!options.reject
        refuse(response)
      })
      onTestFinished(server.close)
      const memory = Store.memory()
      const store = Store.from({
        ...memory,
        setItem: (key, value) => {
          if (!rejecting) return memory.setItem(key, value)
          rejecting = false
          return Promise.reject('refused')
        },
      })
      await saveSession(store, { url: server.url })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [
          tempoId({
            clientId: 'client_1',
            store,
            url: server.url,
          }),
        ],
        transports: { [tempoLocalnet.id]: http() },
      })
      const connector = config.connectors[0]!
      const instance = await connector.getInstance()
      const errors: unknown[] = []
      connector.emitter.on('error', ({ error }) => {
        errors.push(
          error instanceof Accounts.RequestError
            ? [error.name, error.reason, error.status]
            : error.cause === 'refused'
              ? [error.name, error.message]
              : error.name,
        )
      })

      await reconnect(config)
      const first = getConnection(config).status
      await reconnect(config)
      return { errors, statuses: [first, getConnection(config).status] }
    }

    const empty = (response: Http.ServerResponse) =>
      writeJson(response, 200, { tempo: [] })
    const unavailable = (response: Http.ServerResponse) =>
      writeJson(response, 503, {
        error: 'server_error',
        reason: 'upstream_unavailable',
      })
    const [none, refused, signedOut, signedOutEmpty, signedOutRefused, value] =
      await Promise.all([
        run(empty),
        run(unavailable),
        run(writeTempoAccount, { signOut: true }),
        run(empty, { signOut: true }),
        run(unavailable, { signOut: true }),
        run(writeTempoAccount, { reject: true }),
      ])

    expect(none).toMatchInlineSnapshot(`
      {
        "errors": [
          "wagmi.AccountUnavailableError",
        ],
        "statuses": [
          "disconnected",
          "connected",
        ],
      }
    `)
    expect(refused).toMatchInlineSnapshot(`
      {
        "errors": [
          [
            "Accounts.RequestError",
            "upstream_unavailable",
            503,
          ],
        ],
        "statuses": [
          "disconnected",
          "connected",
        ],
      }
    `)
    expect(signedOut).toMatchInlineSnapshot(`
      {
        "errors": [],
        "statuses": [
          "disconnected",
          "disconnected",
        ],
      }
    `)
    expect(signedOutEmpty).toMatchInlineSnapshot(`
      {
        "errors": [],
        "statuses": [
          "disconnected",
          "disconnected",
        ],
      }
    `)
    expect(signedOutRefused).toMatchInlineSnapshot(`
      {
        "errors": [],
        "statuses": [
          "disconnected",
          "disconnected",
        ],
      }
    `)
    expect(value).toMatchInlineSnapshot(`
      {
        "errors": [
          [
            "Error",
            "The read of the Tempo Account failed.",
          ],
        ],
        "statuses": [
          "disconnected",
          "connected",
        ],
      }
    `)
  })

  test('emits the refusal of a restore as one `error` for concurrent `isAuthorized` calls, as an `Error` for a value that is none, and as itself for an `AbortError` of the store', async () => {
    const refused = async (reason: unknown, count: number) => {
      let reads = 0
      let reject: ((reason: unknown) => void) | undefined
      // As the callback of `redirect`, every restore of the page shares one result.
      const restored = new Promise<void>((_, fail) => {
        reject = fail
      })
      const config = createConfig({
        chains: [tempo],
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [
              Plugin.from({
                hooks: {
                  restore() {
                    reads += 1
                    return restored
                  },
                },
                id: 'callback',
              }),
            ],
            store: Store.memory(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports: { [tempo.id]: http('http://127.0.0.1:9') },
      })
      const connector = config.connectors[0]!
      const errors: unknown[] = []
      connector.emitter.on('error', ({ error }) => {
        errors.push({
          cause: error === reason ? 'none' : error.cause === reason,
          error: error instanceof Error,
          name: error.name,
        })
      })
      const calls = Promise.allSettled(
        Array.from({ length: count }, () => connector.isAuthorized()),
      )
      await expect.poll(() => reads > 0).toBe(true)
      reject!(reason)
      const results = await calls
      const emitted = [...errors]
      // The refusal of a later restore is a new error, also where its value equals the first.
      await connector.isAuthorized().catch(() => undefined)
      return {
        errors: emitted,
        later: errors.length - emitted.length,
        results: results.map(({ status }) => status),
      }
    }

    expect({
      aborted: await refused(
        new DOMException('The transaction was aborted.', 'AbortError'),
        1,
      ),
      denied: await refused(
        new Accounts.RequestError({
          code: 'access_denied',
          message: 'User denied access',
          status: 0,
        }),
        2,
      ),
      value: await refused('refused', 2),
    }).toMatchInlineSnapshot(`
      {
        "aborted": {
          "errors": [
            {
              "cause": "none",
              "error": true,
              "name": "AbortError",
            },
          ],
          "later": 1,
          "results": [
            "rejected",
          ],
        },
        "denied": {
          "errors": [
            {
              "cause": true,
              "error": true,
              "name": "UserRejectedRequestError",
            },
          ],
          "later": 1,
          "results": [
            "rejected",
            "rejected",
          ],
        },
        "value": {
          "errors": [
            {
              "cause": true,
              "error": true,
              "name": "Error",
            },
          ],
          "later": 1,
          "results": [
            "rejected",
            "rejected",
          ],
        },
      }
    `)
  })

  test('returns no accounts from `eth_accounts` and `getAccounts` on a denied restore, and still rejects on a server error', async () => {
    const makeConfig = (error: Accounts.RequestError) => {
      let restores = 0
      return createConfig({
        chains: [tempo, tempoModerato],
        connectors: [
          tempoId({
            clientId: 'https://app.example.com',
            plugins: [
              Plugin.from({
                hooks: {
                  restore() {
                    restores += 1
                    if (restores > 1) return Promise.resolve()
                    return Promise.reject(error)
                  },
                },
                id: 'callback',
              }),
            ],
            store: Store.memory(),
            url: 'http://127.0.0.1:9',
          }),
        ],
        transports: {
          [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
          [tempoModerato.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        },
      })
    }
    const denied = () =>
      new Accounts.RequestError({
        code: 'access_denied',
        message: 'User denied access',
        status: 0,
      })
    const failed = () =>
      new Accounts.RequestError({
        code: 'server_error',
        message: 'Temporary failure',
        status: 500,
      })

    const providerConnector = makeConfig(denied()).connectors[0]!
    const provider = await providerConnector.getProvider()
    await provider.request({ method: 'eth_chainId' })
    const rpcDenied = await provider.request({ method: 'eth_accounts' })

    const accountsConnector = makeConfig(denied()).connectors[0]!
    const getAccountsDenied = await accountsConnector.getAccounts()

    const failedProvider =
      await makeConfig(failed()).connectors[0]!.getProvider()
    const rpcFailed = await failedProvider
      .request({ method: 'eth_accounts' })
      .catch((error: Error & { code?: unknown }) => ({
        code: error.code ?? null,
        name: error.name,
      }))

    const getAccountsFailed = await makeConfig(failed())
      .connectors[0]!.getAccounts()
      .catch((error: Error & { code?: unknown }) => ({
        code: error.code ?? null,
        name: error.name,
      }))

    expect({
      getAccountsDenied,
      getAccountsFailed,
      rpcDenied,
      rpcFailed,
    }).toMatchInlineSnapshot(`
      {
        "getAccountsDenied": [],
        "getAccountsFailed": {
          "code": "server_error",
          "name": "Accounts.RequestError",
        },
        "rpcDenied": [],
        "rpcFailed": {
          "code": "server_error",
          "name": "Accounts.RequestError",
        },
      }
    `)
  })

  test("disconnects at the access key's expiry when another tab's sign-in replaces a session whose `disconnect` failed", async () => {
    const store = Store.memory()
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const firstOwner = Secp256k1.randomPrivateKey()
    const secondOwner = Secp256k1.randomPrivateKey()
    const firstKey = createAccessKey({ chainId: tempo.id, owner: firstOwner })
    await store.setItem(key, {
      state: {
        session: Session.from({
          accessKey: firstKey,
          accessToken: 'first-access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: 'first-refresh-token',
          user: { email: 'first@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    const otherHolder: { context?: Plugin.Context } = {}
    Accounts.create({
      chain: tempo.id,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          id: 'capture',
          setup(context) {
            otherHolder.context = context
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await connect(config, { connector: config.connectors[0]! })
    const instance = await config.connectors[0]!.getInstance()
    // `disconnect` fails against the unreachable revocation endpoint, leaving wagmi held.
    const disconnectError = await disconnect(config).catch(
      (error: Error) => error.name,
    )
    const duringHeld = getConnection(config).status

    // Another tab signs in with an access key that expires shortly after.
    const expiringKey = createAccessKey({
      chainId: tempo.id,
      expiresIn: 2,
      owner: secondOwner,
    })
    await otherHolder.context!.session.change().commit(
      Session.from({
        accessKey: expiringKey,
        accessToken: 'second-access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'second@example.com', id: 'user_2' },
      }),
    )
    await expect
      .poll(() => getConnection(config).address)
      .toBe(Address.checksum(expiringKey.account))
    const duringSecond = getConnection(config).status
    await expect
      .poll(() => instance.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')

    expect({
      afterExpiry: getConnection(config).status,
      disconnectError,
      duringHeld,
      duringSecond,
      replaced: firstKey.account !== expiringKey.account,
    }).toMatchInlineSnapshot(`
      {
        "afterExpiry": "disconnected",
        "disconnectError": "Accounts.RequestError",
        "duringHeld": "connected",
        "duringSecond": "connected",
        "replaced": true,
      }
    `)
  }, 10_000)

  test("stays disconnected after a failed `disconnect` in an unconnected tab when another tab's session expires and is replaced", async () => {
    const store = Store.memory()
    const firstOwner = Secp256k1.randomPrivateKey()
    const secondOwner = Secp256k1.randomPrivateKey()
    const thirdOwner = Secp256k1.randomPrivateKey()
    const config = createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          store,
          url: 'http://127.0.0.1:9',
        }),
      ],
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
    const otherHolder: { context?: Plugin.Context } = {}
    Accounts.create({
      chain: tempo.id,
      clientId: 'https://app.example.com',
      plugins: [
        Plugin.from({
          id: 'capture',
          setup(context) {
            otherHolder.context = context
          },
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    const connector = config.connectors[0]!
    const instance = await connector.getInstance()
    await instance.session.get()
    await otherHolder.context!.session.change().commit(
      Session.from({
        accessKey: createAccessKey({ chainId: tempo.id, owner: firstOwner }),
        accessToken: 'first-access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: 'first-refresh-token',
        user: { email: 'first@example.com', id: 'user_1' },
      }),
    )
    await expect
      .poll(() => instance.session.status.get().status)
      .toBe('signedIn')
    const beforeDisconnect = getConnection(config).status
    const disconnectError = await connector
      .disconnect()
      .catch((error: Error) => error.name)
    const afterDisconnect = getConnection(config).status

    const expiringKey = createAccessKey({
      chainId: tempo.id,
      expiresIn: 2,
      owner: secondOwner,
    })
    await otherHolder.context!.session.change().commit(
      Session.from({
        accessKey: expiringKey,
        accessToken: 'second-access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'second@example.com', id: 'user_2' },
      }),
    )
    await expect
      .poll(() => instance.session.status.get().status)
      .toBe('signedIn')
    const duringSecond = getConnection(config).status
    await expect
      .poll(() => instance.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')
    const afterExpiry = getConnection(config).status

    await otherHolder.context!.session.change().commit(
      Session.from({
        accessKey: createAccessKey({ chainId: tempo.id, owner: thirdOwner }),
        accessToken: 'third-access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'third@example.com', id: 'user_3' },
      }),
    )
    await expect
      .poll(() => instance.session.status.get().status)
      .toBe('signedIn')

    expect({
      afterDisconnect,
      afterExpiry,
      afterReplacement: getConnection(config).status,
      beforeDisconnect,
      disconnectError,
      duringSecond,
    }).toMatchInlineSnapshot(`
      {
        "afterDisconnect": "disconnected",
        "afterExpiry": "disconnected",
        "afterReplacement": "disconnected",
        "beforeDisconnect": "disconnected",
        "disconnectError": "Accounts.RequestError",
        "duringSecond": "disconnected",
      }
    `)
  }, 10_000)

  test('sends one Tempo Account read when several configs on one store reconnect at once', async () => {
    const requests: string[] = []
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const server = await serve(async (request, response) => {
      recordRequest(requests, request)
      await held
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const configs = Array.from({ length: 3 }, () =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({ clientId: 'client_1', store, url: server.url }),
          ],
          transports: {
            [tempoLocalnet.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
          },
        }),
      )

      const reconnecting = Promise.all(
        configs.map((config) => reconnect(config)),
      )
      // The first response waits until every config started its read: as a request, or as a wait
      // for the read of the same token, as those of the tabs that a browser restores at once.
      await expect
        .poll(async () => {
          const { pending = [] } = await navigator.locks.query()
          const waiting = pending.filter((lock) =>
            lock.name?.includes(':account:'),
          )
          return requests.length + waiting.length
        })
        .toBe(3)
      release()
      await reconnecting

      expect({
        accounts: configs.map((config) => getConnection(config).address),
        requests,
      }).toMatchInlineSnapshot(`
        {
          "accounts": [
            "0x000000000000000000000000000000000000dEaD",
            "0x000000000000000000000000000000000000dEaD",
            "0x000000000000000000000000000000000000dEaD",
          ],
          "requests": [
            "GET /v1/account Bearer access-token-0",
          ],
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('saves the Tempo Account that `reconnect` reads in one hold of a shared store', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      recordRequest(requests, request)
      return writeTempoAccount(response)
    })
    try {
      const memory = Store.memory()
      await saveSession(memory, { url: server.url })
      // A store that processes share, such as `Store.redis`, whose lock each hold of the session takes.
      const holds: string[] = []
      const store = Store.from({
        ...memory,
        local: false,
        lock(name, fn, options) {
          holds.push(name)
          return memory.lock!(name, fn, options)
        },
      })
      const config = createConfig({
        chains: [tempoLocalnet],
        connectors: [tempoId({ clientId: 'client_1', store, url: server.url })],
        transports: {
          [tempoLocalnet.id]: http('http://127.0.0.1:9', { retryCount: 0 }),
        },
      })

      await reconnect(config)
      await expect
        .poll(async () =>
          Boolean(
            (
              (await memory.getItem(sessionKey(server.url))) as {
                state: { session: Session.Any }
              }
            ).state.session.account,
          ),
        )
        .toBe(true)
      // Web Locks grant in order, so each hold that the reconnect queued ran before this one.
      await navigator.locks.request(
        `${sessionKey(server.url)}:exclusive`,
        () => {},
      )

      expect({ holds: holds.length, requests }).toMatchInlineSnapshot(`
        {
          "holds": 1,
          "requests": [
            "GET /v1/account Bearer access-token-0",
          ],
        }
      `)
    } finally {
      await server.close()
    }
  })
})

describe('wagmi', () => {
  test('reads the shared `Store.file` once at the first `reconnect` or `connect` of a process with a held session, also with `chainId`', async () => {
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    const path = Path.join(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
      'store.json',
    )
    const file = Store.file(path)
    await file.setItem(key, await (await sessionStore()).getItem(key))
    const reads: string[] = []
    const store = Store.from({
      ...file,
      async getItem(name) {
        if (name === key) reads.push(name)
        return file.getItem(name)
      },
    })
    /** Returns the reads of the session and the status after `action` on a new instance. */
    async function readsOf(action: (config: wagmi.Config) => Promise<unknown>) {
      const accounts = Accounts.create({
        clientId: 'https://app.example.com',
        plugins: [wagmi()],
        store,
        url: 'http://127.0.0.1:9',
      })
      reads.length = 0

      await action(accounts.wagmi)

      return {
        reads: reads.length,
        status: getConnection(accounts.wagmi).status,
      }
    }

    const results = {
      connect: await readsOf((config) =>
        connect(config, { connector: config.connectors[0]! }),
      ),
      connectWithChainId: await readsOf((config) =>
        connect(config, {
          chainId: tempo.id,
          connector: config.connectors[0]!,
        }),
      ),
      reconnect: await readsOf((config) => reconnect(config)),
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "connect": {
          "reads": 1,
          "status": "connected",
        },
        "connectWithChainId": {
          "reads": 1,
          "status": "connected",
        },
        "reconnect": {
          "reads": 1,
          "status": "connected",
        },
      }
    `)
  })

  test("sends the session's access token on the owner's account read without a `viem` plugin", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_test",42431]',
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({ chainId: 4217, owner }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        requests.push(
          `${request.method} ${new URL(request.url).pathname} ${request.headers.get('authorization')}`,
        )
        return Promise.resolve(
          Response.json({ error: 'temporarily_unavailable' }, { status: 503 }),
        )
      }) as typeof globalThis.fetch,
      plugins: [wagmi()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // The session's access key is on another chain, so the owner signs, and the signature reads
    // the account first.
    await accounts.viem.account
      .signMessage({ message: 'hello' })
      .catch((error: unknown) => error)

    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/account Bearer access-token",
      ]
    `)
  })

  test('sends a payment with the access key without a `viem` plugin, also after `relay`, as with one', async (context) => {
    // The instance's chain is Tempo localnet, whose default RPC URL is http://localhost:8545. The test
    // holds the port with a node that answers each request with an error, so the payment fails at
    // the RPC. Another test file can serve the port meanwhile, which then skips this test.
    const node = Http.createServer((_, response) => {
      response.writeHead(503)
      response.end()
    })
    const listening = await new Promise<boolean>((resolve, reject) => {
      node.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') resolve(false)
        else reject(error)
      })
      node.listen(8545, '127.0.0.1', () => resolve(true))
    })
    if (!listening) {
      context.skip()
      return
    }
    onTestFinished(
      () => new Promise<void>((resolve) => node.close(() => resolve())),
    )

    const owner = Secp256k1.randomPrivateKey()
    const cases = {
      'relay(), wagmi()': [relay({ apiKey: 'key', verify: false }), wagmi()],
      'viem(), wagmi()': [viem(), wagmi()],
      'wagmi()': [wagmi()],
    } as const

    const entries = await Promise.all(
      Object.entries(cases).map(async ([name, plugins]) => {
        const store = Store.memory()
        await store.setItem(
          'tempo-id:session:["http://127.0.0.1:9","client_1",1337]',
          {
            state: {
              session: Session.from({
                accessKey: createAccessKey({ chainId: 1337, owner }),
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
          clientId: 'client_1',
          plugins,
          store,
          url: 'http://127.0.0.1:9',
        })
        await accounts.session.get()

        const error = await accounts
          .pay({
            amount: '1',
            to: '0x0000000000000000000000000000000000000001',
            token: '0x20c0000000000000000000000000000000000000',
          })
          .then(
            () => undefined,
            (error: Error) => error,
          )
        return [name, error?.name] as const
      }),
    )

    expect(Object.fromEntries(entries)).toMatchInlineSnapshot(`
      {
        "relay(), wagmi()": "ContractFunctionExecutionError",
        "viem(), wagmi()": "ContractFunctionExecutionError",
        "wagmi()": "ContractFunctionExecutionError",
      }
    `)
  })

  test('passes the instance through when extending the default viem plugin, so a payment above the access key limit is sent with `device`', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const token = '0x20c0000000000000000000000000000000000000' as const
    const accessKey = createAccessKey({
      chainId: 1337,
      limits: [{ limit: 1_000_000n, token }],
      owner,
    })
    const cases = {
      'device(), viem(), wagmi()': [
        device({ onCode: () => {} }),
        viem(),
        wagmi(),
      ],
      'device(), wagmi()': [device({ onCode: () => {} }), wagmi()],
      'wagmi()': [wagmi()],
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
        "device(), viem(), wagmi()": "ContractFunctionExecutionError",
        "device(), wagmi()": "ContractFunctionExecutionError",
        "wagmi()": "Actions.account.PageRequiredError",
      }
    `)
  })

  test('keeps the actions of guest sessions out of the initial load of an app that builds its wagmi config from the instance', async () => {
    const source = (path: string) =>
      JSON.stringify(Path.join(import.meta.dirname, '..', path))
    const build = await rolldown({
      external: ['react', 'react/jsx-runtime'],
      input: 'entry',
      onLog: () => undefined,
      platform: 'browser',
      plugins: [
        {
          load: (id) =>
            id === 'entry'
              ? [
                  `import { create } from ${source('internal/DefaultAccounts.ts')}`,
                  `import { viem } from ${source('plugins/viem.ts')}`,
                  `import { wagmi } from ${source('wagmi/index.ts')}`,
                  "export const accounts = create({ accessKey: () => ({ expiry: '1d', limits: [{ limit: '100', token: 'ousd' }] }), chain: 'testnet', plugins: [viem(), wagmi()] })",
                ].join('\n')
              : undefined,
          name: 'entry',
          resolveId: (id) => (id === 'entry' ? id : undefined),
        },
      ],
    })
    const output = await build.generate({ format: 'esm' })
    await build.close()

    // The initial load is the entry chunk and each chunk that it imports statically.
    const chunks = new Map(
      output.output.flatMap((chunk) =>
        chunk.type === 'chunk' ? [[chunk.fileName, chunk] as const] : [],
      ),
    )
    const initial = new Set<string>()
    const pending = [...chunks.values()]
      .filter((chunk) => chunk.isEntry)
      .map((chunk) => chunk.fileName)
    while (pending.length > 0) {
      const file = pending.pop()!
      if (initial.has(file)) continue
      initial.add(file)
      pending.push(...(chunks.get(file)?.imports ?? []))
    }
    const actions = [...initial]
      .flatMap((file) => Object.entries(chunks.get(file)!.modules))
      .filter(([, module]) => module.renderedLength > 0)
      .map(([path]) =>
        Path.relative(Path.join(import.meta.dirname, '..'), path),
      )
      .filter((path) => path.startsWith('actions/'))
      .sort()

    expect(actions).toMatchInlineSnapshot(`
      [
        "actions/funding.ts",
      ]
    `)
  })

  test('reads the Tempo Account of a session without an access key once, also with a config of overrides beside the default config', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_1",4217]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'client_1',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        requests.push(`${request.method} ${new URL(request.url).pathname}`)
        return Promise.resolve(
          Response.json({ error: 'temporarily_unavailable' }, { status: 503 }),
        )
      }) as typeof globalThis.fetch,
      plugins: [wagmi()],
      store,
      url: 'http://127.0.0.1:9',
    })
    const config = accounts.wagmi({ syncConnectedChain: false })

    await reconnect(config)
    await config.connectors[0]!.connect().catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "GET /v1/account",
        "GET /v1/account",
      ]
    `)
  })

  test("shows wagmi's stored connection at the mount of a provider in a later task, on a local chain", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const account = Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: owner }),
    )
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({ chainId: 1337, owner }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // wagmi's storage of the page's earlier load, which held the connection.
    const items = new Map([
      ['wagmi.recentConnectorId', '"tempoId"'],
      [
        'wagmi.store',
        JSON.stringify({
          state: {
            chainId: 1337,
            connections: {
              __type: 'Map',
              value: [
                [
                  'uid_1',
                  {
                    accounts: [account],
                    chainId: 1337,
                    connector: {
                      id: 'tempoId',
                      name: 'Tempo ID',
                      type: 'tempoId',
                      uid: 'uid_1',
                    },
                  },
                ],
              ],
            },
            current: 'uid_1',
          },
          version: 3,
        }),
      ],
    ])
    const reads: string[] = []
    const storage = createStorage({
      storage: {
        getItem(key) {
          reads.push(key)
          return items.get(key) ?? null
        },
        removeItem(key) {
          items.delete(key)
        },
        setItem(key, value) {
          items.set(key, value)
        },
      },
    })
    const accounts = Accounts.create({
      chain: 1337,
      clientId: 'https://app.example.com',
      plugins: [wagmi({ storage })],
      store,
      url: 'http://127.0.0.1:9',
    })
    // A page renders its provider in a later task than the module that creates the instance.
    await expect.poll(() => reads).toContain('wagmi.store')

    const config = accounts.wagmi
    const statuses: string[] = []
    config.subscribe(
      (state) => state.status,
      (status) => statuses.push(status),
    )
    // As `WagmiProvider` does at its mount, which renders the connection before the mount settles.
    const mount = hydrate(config, { reconnectOnMount: true }).onMount()
    const mounted = getConnection(config)
    await mount
    await expect.poll(() => getConnection(config).status).toBe('connected')

    expect({
      address: mounted.address === account,
      status: mounted.status,
      statuses,
    }).toMatchInlineSnapshot(`
      {
        "address": true,
        "status": "reconnecting",
        "statuses": [
          "reconnecting",
          "connected",
        ],
      }
    `)
  })
  test('sends the refreshed access token once when the connector of a config of overrides recovers from a refused Tempo Account read, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (requests.length === 2) return writeRefusal(response)
      return writeJson(response, 400, {
        error: 'invalid_request',
        reason: 'invalid_field',
      })
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        plugins: [wagmi()],
        store,
        url: server.url,
      })
      await accounts.session.get()
      await expect.poll(() => requests.length).toBe(1)
      // The default config's connector reads each new session first.
      const config = accounts.wagmi({ syncConnectedChain: false })

      const result = await config.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": "invalid_field",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test("joins the settled read of a session that a refresh committed during a refused Tempo Account read, and sends that session's access token once, on a local chain", async () => {
    const requests: string[] = []
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const server = await serve(async (request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (request.headers.authorization !== 'Bearer access-token-0')
        return writeJson(response, 400, {
          error: 'invalid_request',
          reason: 'invalid_field',
        })
      await held
      return writeRefusal(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        plugins: [wagmi()],
        store,
        url: server.url,
      })

      const connecting = accounts.wagmi.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      await expect.poll(() => requests.length).toBe(1)
      await accounts.session.refresh()
      await expect.poll(() => requests.length).toBe(3)
      release()
      const result = await connecting

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": "invalid_field",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('keeps recovery for a session that an unrelated refresh in progress issued while a refused Tempo Account read joined it, on a local chain', async () => {
    const requests: string[] = []
    let releaseRead = () => {}
    let releaseRefresh = () => {}
    const heldRead = new Promise<void>((resolve) => (releaseRead = resolve))
    const heldRefresh = new Promise<void>(
      (resolve) => (releaseRefresh = resolve),
    )
    const server = await serve(async (request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') {
        const index = requests.filter((entry) =>
          entry.startsWith('POST /oauth2/token'),
        ).length
        if (index === 1) await heldRefresh
        return writeTokens(response, requests)
      }
      if (request.headers.authorization === 'Bearer access-token-0') {
        await heldRead
        return writeRefusal(response)
      }
      if (request.headers.authorization === 'Bearer access-token-1')
        return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        plugins: [wagmi()],
        store,
        url: server.url,
      })

      const connecting = accounts.wagmi.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )
      await expect.poll(() => requests.length).toBe(1)
      // Start an unrelated refresh in progress, then refuse the first account read so recover joins
      // that in-flight refresh instead of issuing its own.
      const refreshing = accounts.session.refresh()
      await expect.poll(() => requests.length).toBe(2)
      releaseRead()
      await new Promise((resolve) => setTimeout(resolve, 25))
      releaseRefresh()
      await refreshing
      const result = await connecting

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-2",
          ],
          "result": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('refreshes after a refused Tempo Account read when another read saved the account with the refused access token, on a local chain', async () => {
    const requests: string[] = []
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const server = await serve(async (request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (requests.length > 1) return writeTempoAccount(response)
      await held
      return writeRefusal(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        plugins: [wagmi()],
        store,
        url: server.url,
      })

      const connecting = accounts.wagmi.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )
      await expect.poll(() => requests.length).toBe(1)
      await accounts.account.get({
        accessToken: 'access-token-0',
        chainId: 1337,
      })
      await expect
        .poll(() => accounts.session.status.get().session?.account?.address)
        .toBeDefined()
      release()
      const result = await connecting

      expect({
        accessToken: accounts.session.status.get().session?.accessToken,
        requests,
        result,
      }).toMatchInlineSnapshot(`
        {
          "accessToken": "access-token-1",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
          ],
          "result": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('blocks a second refresh across instances when the recovery rotation stays pending and no successor was recorded, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      return writeRefusal(response)
    })
    try {
      const memory = Store.memory()
      const store = Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        async setItem(key, value, options) {
          // Fail both the completed rotation write and the successor update on the recovery
          // record, leaving a pending rotation entry and a recovery record without `successor`.
          if (
            key.endsWith(':rotated') &&
            Array.isArray(value) &&
            value.some((entry) => entry.to === 'refresh-token-1')
          )
            throw new Error('The rotation completion failed.')
          if (
            key.endsWith(':recovery') &&
            typeof value === 'object' &&
            value !== null &&
            'successor' in value
          )
            throw new Error('The successor update failed.')
          return memory.setItem(key, value, options)
        },
      })
      await saveSession(store, { url: server.url })
      const configs = [0, 1].map(() =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({
              clientId: 'client_1',
              store,
              url: server.url,
            }),
          ],
          transports: { [tempoLocalnet.id]: http() },
        }),
      )

      const first = await configs[0]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      const second = await configs[1]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )

      expect({ first, requests, second }).toMatchInlineSnapshot(`
        {
          "first": "invalid_token",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-1",
          ],
          "second": "invalid_token",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('blocks the recovered session across instances via its recorded successor when the rotation write fails, while allowing an independent later sign-in, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (request.headers.authorization === 'Bearer access-token-2')
        return writeTempoAccount(response)
      return writeRefusal(response)
    })
    try {
      const memory = Store.memory()
      const store = Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        async setItem(key, value, options) {
          if (
            key.endsWith(':rotated') &&
            Array.isArray(value) &&
            value.some((entry) => entry.to === 'refresh-token-1')
          )
            throw new Error('The rotation completion failed.')
          return memory.setItem(key, value, options)
        },
      })
      await saveSession(store, { url: server.url })
      const configs = [0, 1, 2].map(() =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({
              clientId: 'client_1',
              store,
              url: server.url,
            }),
          ],
          transports: { [tempoLocalnet.id]: http() },
        }),
      )

      const first = await configs[0]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      const second = await configs[1]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      await saveSession(store, { index: 9, url: server.url })
      const third = await configs[2]!.connectors[0]!.connect().catch(
        (error: unknown) => error,
      )

      expect({ first, requests, second, third }).toMatchInlineSnapshot(`
        {
          "first": "invalid_token",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-9",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-2",
          ],
          "second": "invalid_token",
          "third": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('blocks a second refresh across instances when later rotations evicted the recovery lineage from the rotation list, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      return writeRefusal(response)
    })
    try {
      const memory = Store.memory()
      const store = Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      })
      await saveSession(store, { url: server.url })
      const configs = [0, 1].map(() =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({
              clientId: 'client_1',
              store,
              url: server.url,
            }),
          ],
          transports: { [tempoLocalnet.id]: http() },
        }),
      )

      const first = await configs[0]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      // Nine further rotations fill and evict both `refresh-token-0` and `refresh-token-1` from
      // the 8-entry rotation history within the recovery window.
      const now = Date.now()
      await store.setItem(
        `${sessionKey(server.url)}:rotated`,
        Array.from({ length: 8 }, (_, offset) => ({
          at: now + offset,
          from: Hash.sha256(Bytes.fromString(`refresh-token-${offset + 2}`), {
            as: 'Hex',
          }),
          to: `refresh-token-${offset + 3}`,
        })),
      )
      await saveSession(store, { index: 10, url: server.url })
      const second = await configs[1]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )

      expect({ first, requests, second }).toMatchInlineSnapshot(`
        {
          "first": "invalid_token",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-10",
          ],
          "second": "invalid_token",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('blocks a second refresh when an account read started within the recovery window and its refusal arrives past the window, on a local chain', async () => {
    const requests: string[] = []
    let delaySecond = false
    const server = await serve(async (request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (
        delaySecond &&
        request.headers.authorization === 'Bearer access-token-1'
      )
        await new Promise((resolve) => setTimeout(resolve, 300))
      return writeRefusal(response)
    })
    try {
      const memory = Store.memory()
      // Shift the written recovery record's `at` and `expiresAt` back by 59.8 seconds while
      // preserving the exact TTL margin that the connector sets.
      const shift = 59_800
      const store = Store.from({
        getItem: (key) => memory.getItem(key),
        removeItem: (key) => memory.removeItem(key),
        setItem(key, value, options) {
          if (
            key.endsWith(':recovery') &&
            typeof value === 'object' &&
            value !== null &&
            'at' in value &&
            typeof value.at === 'number'
          )
            return memory.setItem(
              key,
              { ...value, at: value.at - shift },
              options?.expiresAt === undefined
                ? options
                : { ...options, expiresAt: options.expiresAt - shift },
            )
          return memory.setItem(key, value, options)
        },
      })
      await saveSession(store, { url: server.url })
      const configs = [0, 1].map(() =>
        createConfig({
          chains: [tempoLocalnet],
          connectors: [
            tempoId({
              clientId: 'client_1',
              store,
              url: server.url,
            }),
          ],
          transports: { [tempoLocalnet.id]: http() },
        }),
      )

      const first = await configs[0]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )
      // Instance B starts its read within the 60s window (`at + 59.8s`), and its refusal arrives
      // 300ms later, past `at + 60s`.
      delaySecond = true
      const second = await configs[1]!.connectors[0]!.connect().catch(
        (error: Accounts.RequestError) => error.reason,
      )

      expect({ first, requests, second }).toMatchInlineSnapshot(`
        {
          "first": "invalid_token",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "GET /v1/account Bearer access-token-1",
          ],
          "second": "invalid_token",
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('recovers when a refused account read of a newly committed session lands while the ordinary refresh is still finishing `afterSignIn`, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token') return writeTokens(response, requests)
      if (request.headers.authorization === 'Bearer access-token-0') {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'server_error' }))
        return
      }
      if (request.headers.authorization === 'Bearer access-token-1')
        return writeRefusal(response)
      return writeTempoAccount(response)
    })
    try {
      const memory = Store.memory()
      let recoveryChecked!: () => void
      const checked = new Promise<void>((resolve) => {
        recoveryChecked = resolve
      })
      const store = Store.from({
        getItem(key) {
          if (key.endsWith(':recovery')) recoveryChecked()
          return memory.getItem(key)
        },
        removeItem: (key) => memory.removeItem(key),
        setItem: (key, value, options) => memory.setItem(key, value, options),
      })
      await saveSession(memory, { url: server.url })
      let releaseHook!: () => void
      let hookEntered!: () => void
      const entered = new Promise<void>((resolve) => {
        hookEntered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        releaseHook = resolve
      })
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        plugins: [
          Plugin.from({
            hooks: {
              async afterSignIn(_context, session) {
                if (session.accessToken === 'access-token-1') {
                  hookEntered()
                  await gate
                }
              },
            },
            id: 'hold-signin',
          }),
          wagmi(),
        ],
        store,
        url: server.url,
      })
      await accounts.session.get()
      // Create the wagmi connector instance so its session subscriber is active.
      const [connector] = accounts.wagmi.connectors
      await connector!.getChainId()
      await expect
        .poll(() => requests.includes('GET /v1/account Bearer access-token-0'))
        .toBe(true)

      // An ordinary refresh commits `access-token-1` and pauses in `afterSignIn`. The subscriber
      // starts reading `access-token-1`, which Tempo ID refuses before `afterSignIn` resolves.
      const refreshing = accounts.session.refresh()
      await entered
      await checked
      // Let `recover` finish awaiting its parallel reads and join `rotating` before releasing.
      await new Promise((resolve) => setTimeout(resolve, 20))
      releaseHook()
      await refreshing
      await expect
        .poll(() => accounts.session.status.get().session?.accessToken)
        .toBe('access-token-2')
      const result = await connector!.connect().catch((error: unknown) => error)

      expect({
        accessToken: accounts.session.status.get().session?.accessToken,
        requests,
        result,
      }).toMatchInlineSnapshot(`
        {
          "accessToken": "access-token-2",
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-2",
          ],
          "result": {
            "accounts": [
              "0x000000000000000000000000000000000000dEaD",
            ],
            "chainId": 1337,
          },
        }
      `)
    } finally {
      await server.close()
    }
  })

  test('marks a short-lived recovered session before subscribers start its account read, sending one refresh even while `afterSignIn` runs, on a local chain', async () => {
    const requests: string[] = []
    const server = await serve((request, response) => {
      const pathname = recordRequest(requests, request)
      if (pathname === '/oauth2/token')
        return writeTokens(response, requests, { expiresIn: 3 })
      return writeRefusal(response)
    })
    try {
      const store = Store.memory()
      await saveSession(store, { url: server.url })
      let releaseHook!: () => void
      let hookEntered!: () => void
      const entered = new Promise<void>((resolve) => {
        hookEntered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        releaseHook = resolve
      })
      const accounts = Accounts.create({
        chain: 1337,
        clientId: 'client_1',
        plugins: [
          Plugin.from({
            hooks: {
              async afterSignIn(_context, session) {
                if (session.accessToken === 'access-token-1') {
                  hookEntered()
                  await gate
                }
              },
            },
            id: 'hold-recovered',
          }),
          wagmi(),
        ],
        store,
        url: server.url,
      })
      const [connector] = accounts.wagmi.connectors

      const connecting = connector!
        .connect()
        .catch((error: Accounts.RequestError) => error.reason)
      await entered
      // Wait for the subscriber's refused read of `access-token-1` to land while `afterSignIn`
      // is still pending; `reads.recovered` already holds the session, so no second refresh runs.
      await expect
        .poll(() => requests.includes('GET /v1/account Bearer access-token-1'))
        .toBe(true)
      releaseHook()
      const result = await connecting

      expect({ requests, result }).toMatchInlineSnapshot(`
        {
          "requests": [
            "GET /v1/account Bearer access-token-0",
            "POST /oauth2/token",
            "GET /v1/account Bearer access-token-1",
          ],
          "result": "invalid_token",
        }
      `)
    } finally {
      await server.close()
    }
  })
})

describe('machines.connect', () => {
  test('selects the chain before a failed call again, only for the latest call and without another switch or session', () => {
    const [initial] = initialTransition(machines.connect)

    const switched = step(initial, {
      chainId: tempo.id,
      target: tempoModerato.id,
      type: 'connect.start',
    })
    const own = step(switched, {
      chainId: tempoModerato.id,
      type: 'chain.change',
    })
    const other = step(switched, {
      chainId: tempoDevnet.id,
      type: 'chain.change',
    })
    const session = step(switched, { type: 'session.change' })
    const later = step(switched, {
      chainId: tempoModerato.id,
      target: tempoDevnet.id,
      type: 'connect.start',
    })
    const ended = step(later, { attempt: 1, type: 'connect.end' })
    const plain = step(switched, {
      chainId: undefined,
      target: undefined,
      type: 'connect.start',
    })
    const queued = step(switched, { type: 'chain.switch' })

    expect({
      ended: machines.earlier(ended, 2),
      first: machines.earlier(later, 1),
      initial: machines.earlier(initial, 0),
      later: machines.earlier(later, 2),
      other: machines.earlier(other, 1),
      own: machines.earlier(own, 1),
      plain: machines.earlier(plain, 1),
      queued: machines.earlier(queued, 1),
      session: machines.earlier(session, 1),
      switched: machines.earlier(switched, 1),
    }).toMatchInlineSnapshot(`
      {
        "ended": 4217,
        "first": undefined,
        "initial": undefined,
        "later": 4217,
        "other": undefined,
        "own": 4217,
        "plain": undefined,
        "queued": undefined,
        "session": undefined,
        "switched": 4217,
      }
    `)
    expect(ended.value).toMatchInlineSnapshot(`"switched"`)
  })

  test('reaches every state along its shortest paths, handles every event type, and agrees with `select`', () => {
    const snapshots = getShortestPaths(machines.connect, traversal).map(
      (path) => path.state,
    )

    const reached = new Set(snapshots.map((snapshot) => snapshot.value))
    const handled = new Set(
      snapshots.flatMap((snapshot) =>
        traversal
          .events(snapshot)
          .filter((event) => snapshot.can(event))
          .map((event) => event.type),
      ),
    )

    expect([...reached].sort()).toMatchInlineSnapshot(`
      [
        "idle",
        "switched",
      ]
    `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
    expect(
      snapshots.every(
        (snapshot) =>
          machines.select(snapshot.context) === snapshot.value &&
          (snapshot.context.chainId !== undefined ||
            snapshot.context.pending.length === 0),
      ),
    ).toBe(true)
  })

  /** Returns the snapshot after `steps`, in order, from `snapshot`. */
  function step(
    snapshot: machines.connect.Snapshot,
    ...steps: readonly machines.connect.Event[]
  ) {
    return steps.reduce(
      (current, event) => getNextSnapshot(machines.connect, current, event),
      snapshot,
    )
  }

  /**
   * The events of each type that the connector sends from a snapshot. A call that ends is the
   * latest call or the call before it.
   */
  const events: {
    [type in machines.connect.Event['type']]: (
      snapshot: machines.connect.Snapshot,
    ) => readonly machines.connect.Event[]
  } = {
    'chain.change': () => [
      { chainId: tempoModerato.id, type: 'chain.change' },
      { chainId: tempoDevnet.id, type: 'chain.change' },
    ],
    'chain.switch': () => [{ type: 'chain.switch' }],
    'connect.end': (snapshot) => [
      { attempt: snapshot.context.attempt, type: 'connect.end' },
      { attempt: snapshot.context.attempt - 1, type: 'connect.end' },
    ],
    'connect.start': () => [
      { chainId: tempo.id, target: tempoModerato.id, type: 'connect.start' },
      { chainId: undefined, target: undefined, type: 'connect.start' },
    ],
    'session.change': () => [{ type: 'session.change' }],
  }

  /** The traversal of {@link getShortestPaths}, over every event that {@link events} offers. */
  const traversal = {
    events: (snapshot: machines.connect.Snapshot) => [
      ...events['chain.change'](snapshot),
      ...events['chain.switch'](snapshot),
      ...events['connect.end'](snapshot),
      ...events['connect.start'](snapshot),
      ...events['session.change'](snapshot),
    ],
    serializeState: (snapshot: machines.connect.Snapshot) =>
      JSON.stringify(snapshot.value),
  }
})

describe('machines.disconnect', () => {
  test('reserves registrations only for delegates that return a result', () => {
    const actor = createActor(machines.disconnect).start()
    actor.send({ type: 'action.announce' })
    actor.send({ type: 'action.announce' })
    actor.send({ type: 'action.consume' })
    expect(actor.getSnapshot().context.awaiting).toMatchInlineSnapshot(`0`)
    expect(actor.getSnapshot().context.announced).toMatchInlineSnapshot(`1`)

    actor.send({ type: 'action.consume' })
    actor.send({ action: true, type: 'connection.start' })
    expect(actor.getSnapshot().context.announced).toMatchInlineSnapshot(`0`)
    expect(actor.getSnapshot().context.awaiting).toMatchInlineSnapshot(`1`)

    actor.send({
      action: true,
      active: [listener],
      handler: { connect: listener, disconnect: listener },
      type: 'listeners.register',
    })
    expect(actor.getSnapshot().context.awaiting).toBe(0)
  })

  test('retains callback pairs while the config follows connect or disconnect', () => {
    const actor = createActor(machines.disconnect).start()
    const first = { connect: () => {}, disconnect: () => {} }
    const second = { connect: () => {}, disconnect: () => {} }
    const third = { connect: () => {}, disconnect: () => {} }

    for (const handler of [first, second, third]) {
      actor.send({
        action: true,
        active: [first.connect, handler.disconnect],
        handler,
        type: 'listeners.register',
      })
    }

    expect(actor.getSnapshot().context.handlers).toEqual([first, third])
  })

  test.each([false, true])(
    'checks cleanup after removal with following=%s',
    (following) => {
      const [initial] = initialTransition(machines.disconnect)
      const removed = step(initial, { type: 'connection.removed' })
      expect(machines.needsCleanup(initial, following)).toBe(true)
      expect(machines.needsCleanup(removed, following)).toBe(following)
    },
  )

  test('signs out until the last of two overlapping sign-outs settles', () => {
    const [initial] = initialTransition(machines.disconnect)

    const connected = step(initial, { type: 'connection.start' })
    const first = step(connected, { type: 'signOut.start' })
    const second = step(first, { type: 'signOut.start' })
    const one = step(second, { type: 'signOut.finish' })
    const none = step(one, { type: 'signOut.finish' })

    expect(initial.value).toMatchInlineSnapshot(`"idle"`)
    expect(first.value).toMatchInlineSnapshot(`"signingOut"`)
    expect(one.value).toMatchInlineSnapshot(`"signingOut"`)
    expect(one.context.runs).toMatchInlineSnapshot(`1`)
    expect(none.value).toMatchInlineSnapshot(`"idle"`)
    expect(machines.signingOut(one)).toMatchInlineSnapshot(`true`)
    expect(machines.signingOut(none)).toMatchInlineSnapshot(`false`)
  })

  test('holds the ended session after a failed sign-out, until a retry or a change of the session', () => {
    const [initial] = initialTransition(machines.disconnect)

    const failed = step(
      initial,
      { type: 'connection.start' },
      { type: 'signOut.start' },
      { type: 'signOut.fail' },
    )
    const unconnected = step(
      initial,
      { type: 'signOut.start' },
      { type: 'signOut.fail' },
    )
    const connectedDuringClear = step(
      initial,
      { type: 'signOut.start' },
      { type: 'connection.start' },
      { type: 'signOut.fail' },
    )
    const addressed = step(failed, { addressed: true, type: 'session.change' })
    const unaddressed = step(failed, {
      addressed: false,
      type: 'session.change',
    })
    const retried = step(
      failed,
      { type: 'signOut.start' },
      { type: 'signOut.finish' },
    )

    expect(failed.value).toMatchInlineSnapshot(`"held"`)
    expect(machines.held(failed)).toMatchInlineSnapshot(`true`)
    expect(machines.stale(failed)).toMatchInlineSnapshot(`true`)
    expect(unconnected.value).toMatchInlineSnapshot(`"idle"`)
    expect(machines.held(unconnected)).toMatchInlineSnapshot(`false`)
    expect(machines.stale(unconnected)).toMatchInlineSnapshot(`false`)
    expect(connectedDuringClear.value).toMatchInlineSnapshot(`"held"`)
    expect(machines.held(connectedDuringClear)).toMatchInlineSnapshot(`true`)
    expect(addressed.value).toMatchInlineSnapshot(`"connected"`)
    expect(machines.stale(addressed)).toMatchInlineSnapshot(`false`)
    expect(unaddressed.value).toMatchInlineSnapshot(`"idle"`)
    expect(machines.stale(unaddressed)).toMatchInlineSnapshot(`false`)
    expect(retried.value).toMatchInlineSnapshot(`"idle"`)
  })

  test("marks a new session at the end of the last sign-out, until wagmi's connection starts or the session ends", () => {
    const [initial] = initialTransition(machines.disconnect)
    const started = step(
      initial,
      { type: 'connection.start' },
      { type: 'signOut.start' },
      { type: 'signOut.start' },
      { type: 'signOut.finish' },
      { type: 'signOut.replaced' },
    )
    const replaced = step(
      started,
      { type: 'signOut.finish' },
      { type: 'signOut.replaced' },
    )

    expect(
      [
        started,
        replaced,
        step(replaced, { type: 'connection.start' }),
        step(replaced, { type: 'session.end' }),
        step(replaced, { type: 'session.expire' }),
        step(replaced, { type: 'signOut.start' }),
      ].map((snapshot) => [snapshot.value, machines.replaced(snapshot)]),
    ).toMatchInlineSnapshot(`
      [
        [
          "signingOut",
          false,
        ],
        [
          "replaced",
          true,
        ],
        [
          "connected",
          false,
        ],
        [
          "lapsed",
          false,
        ],
        [
          "expired",
          false,
        ],
        [
          "signingOut",
          false,
        ],
      ]
    `)
  })

  test("ends a connected session once at its access keys' expiry, until a change of the session", () => {
    const actor = createActor(machines.disconnect).start()

    actor.send({ type: 'connection.start' })
    actor.send({ type: 'session.expire' })
    actor.send({ type: 'session.expire' })
    const expired = actor.getSnapshot()
    actor.send({ addressed: true, type: 'session.change' })
    const changed = actor.getSnapshot()
    actor.send({ type: 'session.expire' })

    expect(expired.value).toMatchInlineSnapshot(`"expired"`)
    expect(machines.expired(expired)).toMatchInlineSnapshot(`true`)
    expect(machines.stale(expired)).toMatchInlineSnapshot(`false`)
    expect(changed.value).toMatchInlineSnapshot(`"idle"`)
    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"idle"`)
    expect(expired.can({ type: 'session.expire' })).toMatchInlineSnapshot(
      `false`,
    )
  })

  test('resumes the connection that an expiry ended, also after a read empties the expired session, until a change of the session', () => {
    const [initial] = initialTransition(machines.disconnect)

    const connected = step(initial, { type: 'connection.start' })
    const expired = step(connected, { type: 'session.expire' })
    const lapsed = step(expired, { type: 'session.clear' })
    const changed = step(lapsed, { addressed: true, type: 'session.change' })

    expect(lapsed.value).toMatchInlineSnapshot(`"lapsed"`)
    expect([connected, expired, lapsed, changed].map(machines.resumes))
      .toMatchInlineSnapshot(`
      [
        false,
        true,
        true,
        false,
      ]
    `)
  })

  test('resumes a connection that the end of the session outside `disconnect` ended, and no session that wagmi never connected here', () => {
    const [initial] = initialTransition(machines.disconnect)

    const ended = step(
      initial,
      { type: 'connection.start' },
      { type: 'session.end' },
    )
    const unconnected = step(
      initial,
      { type: 'session.end' },
      { type: 'session.expire' },
    )
    const disconnected = step(
      initial,
      { type: 'connection.start' },
      { type: 'signOut.start' },
      { type: 'signOut.finish' },
    )
    // A session without an address, such as a dialog's sign-in without an access key, keeps it
    // until the commit of its account read.
    const unread = step(ended, { addressed: false, type: 'session.change' })

    expect(
      [ended, unconnected, disconnected, unread].map(
        (snapshot) => snapshot.value,
      ),
    ).toMatchInlineSnapshot(`
      [
        "lapsed",
        "idle",
        "idle",
        "lapsed",
      ]
    `)
    expect([ended, unconnected, disconnected, unread].map(machines.resumes))
      .toMatchInlineSnapshot(`
        [
          true,
          false,
          false,
          true,
        ]
      `)
  })

  test('reaches every state along its shortest paths, handles every event type, and counts sign-outs only while it signs out', () => {
    const snapshots = getShortestPaths(machines.disconnect, traversal).map(
      (path) => path.state,
    )

    const reached = new Set(snapshots.map((snapshot) => snapshot.value))
    const handled = new Set(
      snapshots.flatMap((snapshot) =>
        traversal
          .events(snapshot)
          .filter((event) => snapshot.can(event))
          .map((event) => event.type),
      ),
    )

    expect([...reached].sort()).toMatchInlineSnapshot(`
      [
        "clearing",
        "connected",
        "expired",
        "held",
        "idle",
        "lapsed",
        "replaced",
        "settled",
        "signingOut",
      ]
    `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
    expect(
      snapshots.every(
        (snapshot) =>
          machines.signingOut(snapshot) === snapshot.context.runs > 0,
      ),
    ).toBe(true)
  })

  /** Returns the snapshot after `steps`, in order, from `snapshot`. */
  function step(
    snapshot: machines.disconnect.Snapshot,
    ...steps: readonly machines.disconnect.Event[]
  ) {
    return steps.reduce(
      (current, event) => getNextSnapshot(machines.disconnect, current, event),
      snapshot,
    )
  }

  const listener = () => {}

  /**
   * The events of each type that the connector sends from a snapshot. A sign-out settles only while
   * one runs, and the traversal starts at most two overlapping sign-outs.
   */
  const events: {
    [type in machines.disconnect.Event['type']]: (
      snapshot: machines.disconnect.Snapshot,
    ) => readonly machines.disconnect.Event[]
  } = {
    'action.announce': () => [{ type: 'action.announce' }],
    'action.consume': () => [{ type: 'action.consume' }],
    'connection.removed': () => [{ type: 'connection.removed' }],
    'connection.start': () => [
      { type: 'connection.start' },
      { action: true, type: 'connection.start' },
    ],
    'listeners.register': () => [
      {
        action: true,
        active: [listener],
        handler: { connect: listener, disconnect: listener },
        type: 'listeners.register',
      },
    ],
    'listeners.setup': () => [{ connect: listener, type: 'listeners.setup' }],
    'session.change': () => [
      { addressed: false, type: 'session.change' },
      { addressed: true, type: 'session.change' },
    ],
    'session.clear': (snapshot) =>
      machines.expired(snapshot) ? [{ type: 'session.clear' }] : [],
    'session.end': () => [{ type: 'session.end' }],
    'session.expire': () => [{ type: 'session.expire' }],
    'signOut.end': (snapshot) =>
      snapshot.context.runs > 0 ? [{ type: 'signOut.end' }] : [],
    'signOut.fail': (snapshot) =>
      snapshot.context.runs > 0 ? [{ type: 'signOut.fail' }] : [],
    'signOut.finish': (snapshot) =>
      snapshot.context.runs > 0 ? [{ type: 'signOut.finish' }] : [],
    'signOut.replaced': () => [{ type: 'signOut.replaced' }],
    'signOut.start': (snapshot) =>
      snapshot.context.runs < 2 ? [{ type: 'signOut.start' }] : [],
  }

  /** The traversal of the machine's graph, keyed by the state. */
  const traversal = {
    events: (snapshot: machines.disconnect.Snapshot) => [
      ...events['action.announce'](snapshot),
      ...events['action.consume'](snapshot),
      ...events['connection.removed'](snapshot),
      ...events['connection.start'](snapshot),
      ...events['listeners.register'](snapshot),
      ...events['listeners.setup'](snapshot),
      ...events['session.change'](snapshot),
      ...events['session.clear'](snapshot),
      ...events['session.end'](snapshot),
      ...events['session.expire'](snapshot),
      ...events['signOut.end'](snapshot),
      ...events['signOut.fail'](snapshot),
      ...events['signOut.finish'](snapshot),
      ...events['signOut.replaced'](snapshot),
      ...events['signOut.start'](snapshot),
    ],
    serializeState: (snapshot: machines.disconnect.Snapshot) =>
      JSON.stringify([
        snapshot.value,
        snapshot.context.announced > 0,
        snapshot.context.runs > 1,
        snapshot.context.awaiting > 0,
        !!snapshot.context.connect,
        snapshot.context.handlers.length > 0,
        snapshot.context.removed,
      ]),
  }
})

/**
 * Returns a function that creates the wagmi config of one tab of a page. Each config holds the
 * `tempoId` connector, which signs in through `accounts/test` with no request, and wagmi's
 * `mock` connector as another wallet, since `injected` needs a window. The configs share one
 * `Store.memory()` and one wagmi storage, as the tabs of a page share IndexedDB and `localStorage`.
 * `plugins` follow the `dialog` plugin of each instance.
 */
function tabs(
  options: {
    beforeRead?: () => Promise<void> | undefined
    plugins?: readonly Plugin.Option[]
  } = {},
) {
  const { plugins = [] } = options
  const store = Store.memory()
  const local = new Map<string, string>()
  return () =>
    createConfig({
      chains: [tempo],
      connectors: [
        tempoId({
          clientId: 'https://app.example.com',
          plugins: [Test.dialog(), ...plugins],
          store,
          url: 'http://127.0.0.1:9',
        }),
        mock({ accounts: ['0x00000000000000000000000000000000000000aa'] }),
      ],
      storage: createStorage({
        storage: {
          getItem: (name) => {
            const pending = options.beforeRead?.()
            return pending
              ? pending.then(() => local.get(name) ?? null)
              : (local.get(name) ?? null)
          },
          removeItem: (name) => void local.delete(name),
          setItem: (name, value) => void local.set(name, value),
        },
      }),
      transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
    })
}

/** Signs in through the `dialog` of `accounts/test`, as the `signIn` of `connect`. */
function signIn(instance: { dialog: { signIn: () => Promise<unknown> } }) {
  return instance.dialog.signIn()
}

/**
 * Returns a store that holds a session of `user_1` with an access key on Tempo mainnet, and
 * `accessToken` as its access token.
 */
async function sessionStore(
  options: {
    accessToken?: string
    expiresIn?: number
    owner?: `0x${string}` | undefined
  } = {},
) {
  const {
    accessToken = 'access-token',
    expiresIn = 3600,
    owner = Secp256k1.randomPrivateKey(),
  } = options
  const store = Store.memory()
  const privateKey = Secp256k1.randomPrivateKey()
  const authorization = KeyAuthorization.from({
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    chainId: BigInt(tempo.id),
    expiry: Math.floor(Date.now() / 1000) + expiresIn,
    type: 'secp256k1',
  })
  const signature = Secp256k1.sign({
    payload: KeyAuthorization.getSignPayload(authorization),
    privateKey: owner,
  })
  await store.setItem(
    'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
    {
      state: {
        session: Session.from({
          accessKey: {
            account: Address.fromPublicKey(
              Secp256k1.getPublicKey({ privateKey: owner }),
            ),
            chainId: tempo.id,
            keyAuthorization: KeyAuthorization.toRpc(
              KeyAuthorization.from(authorization, { signature }),
            ),
            privateKey,
          },
          accessToken,
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    },
  )
  return store
}

/** Returns an access key on `chainId` that `owner` authorized, with its private key. */
function createAccessKey(options: {
  chainId: number
  expiresIn?: number | undefined
  limits?: KeyAuthorization.TokenLimit[] | undefined
  owner: `0x${string}`
}) {
  const privateKey = Secp256k1.randomPrivateKey()
  const authorization = KeyAuthorization.from({
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    chainId: BigInt(options.chainId),
    expiry: Math.floor(Date.now() / 1000) + (options.expiresIn ?? 3600),
    ...(options.limits ? { limits: options.limits } : {}),
    type: 'secp256k1',
  })
  const signature = Secp256k1.sign({
    payload: KeyAuthorization.getSignPayload(authorization),
    privateKey: options.owner,
  })
  return {
    account: Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: options.owner }),
    ),
    chainId: options.chainId,
    keyAuthorization: KeyAuthorization.toRpc(
      KeyAuthorization.from(authorization, { signature }),
    ),
    privateKey,
  }
}

/** Starts a local HTTP server on an ephemeral port and returns its URL and close handle. */
async function serve(
  handler: (
    request: Http.IncomingMessage,
    response: Http.ServerResponse,
  ) => unknown,
) {
  const server = Http.createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch(() => {
      if (!response.headersSent) response.writeHead(500).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as Net.AddressInfo).port}`
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
    url,
  }
}

/**
 * Returns a tab's config on `store` with one `tempoId` connector, its context, and `signIn`, which
 * commits a session of `user` as a sign-in plugin does. The tab adds each refresh token that it
 * revokes to `revoked`.
 */
function revoking(options: {
  revoked: (string | null)[]
  store: Store.Store
  user: string
}) {
  const { revoked, store, user } = options
  let context: Plugin.Context | undefined
  const config = createConfig({
    chains: [tempo],
    connectors: [
      tempoId({
        clientId: 'client_1',
        fetch(input, init) {
          if (new URL(String(input)).pathname === '/oauth2/revoke')
            revoked.push(new URLSearchParams(String(init?.body)).get('token'))
          return Promise.resolve(new Response(null, { status: 200 }))
        },
        plugins: [
          Plugin.from({
            id: 'capture',
            setup(value) {
              context = value
            },
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      }),
    ],
    transports: { [tempo.id]: http('http://127.0.0.1:9', { retryCount: 0 }) },
  })
  return {
    config,
    context: () => context!,
    signIn: () =>
      context!.session.change().commit(
        Session.from({
          accessToken: `access-${user}`,
          expiresAt: Date.now() + 60 * 60 * 1000,
          refreshToken: `refresh-${user}`,
          user: { email: 'user@example.com', id: user },
        }),
      ),
  }
}

/** Returns the store key of the session that {@link saveSession} saves for `url` and `chainId`. */
function sessionKey(url: string, chainId = 1337) {
  return `tempo-id:session:["${url}","client_1",${chainId}]`
}

/**
 * Saves a session of `user_1` without an access key on the local chain to `store`, with
 * `access-token-<index>` and `refresh-token-<index>` as its tokens. `index` defaults to 0, and
 * the access token expires in 30 minutes by default.
 */
async function saveSession(
  store: Store.Store,
  options: {
    expiresAt?: number | undefined
    index?: number | undefined
    url: string
  },
) {
  const { expiresAt = Date.now() + 30 * 60 * 1000, index = 0, url } = options
  await store.setItem(sessionKey(url), {
    state: {
      session: Session.from({
        accessToken: `access-token-${index}`,
        expiresAt,
        refreshToken: `refresh-token-${index}`,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    },
    version: 0,
  })
}

/** Records the method, path, and authorization of `request` in `requests`, and returns its path. */
function recordRequest(requests: string[], request: Http.IncomingMessage) {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  requests.push(
    `${request.method} ${pathname} ${request.headers.authorization ?? ''}`.trim(),
  )
  return pathname
}

/** Writes a JSON response with `status`, `body`, and optional `headers`. */
function writeJson(
  response: Http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  response.writeHead(status, {
    'content-type': 'application/json',
    ...headers,
  })
  response.end(JSON.stringify(body))
}

/** Writes an `invalid_token` refusal for an account read. */
function writeRefusal(response: Http.ServerResponse) {
  writeJson(
    response,
    401,
    { error: 'invalid_token', reason: 'invalid_token' },
    { 'www-authenticate': 'Bearer error="invalid_token"' },
  )
}

/**
 * Writes a token response with `access-token-<n>` and `refresh-token-<n>` for the `n`th refresh
 * in `requests`. `expiresIn` is in seconds, and defaults to an hour.
 */
function writeTokens(
  response: Http.ServerResponse,
  requests: readonly string[],
  options: { expiresIn?: number | undefined } = {},
) {
  const { expiresIn = 3600 } = options
  const index = requests.filter((entry) =>
    entry.startsWith('POST /oauth2/token'),
  ).length
  writeJson(response, 200, {
    access_token: `access-token-${index}`,
    expires_in: expiresIn,
    refresh_token: `refresh-token-${index}`,
    token_type: 'Bearer',
  })
}

/** Writes an account response with the user's Tempo Account. */
function writeTempoAccount(response: Http.ServerResponse) {
  const address = '0x000000000000000000000000000000000000dEaD'
  writeJson(response, 200, {
    id: 'user_1',
    tempo: [
      {
        address,
        config: {
          owners: [{ owner: address, type: 'webAuthn', weight: 1 }],
          salt: '0x00',
          threshold: 1,
          version: '0x0',
        },
        realm: { id: 'default', name: 'Tempo' },
      },
    ],
  })
}
