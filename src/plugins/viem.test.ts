/**
 * Runs the `viem` plugin without a server: the account of the default client before and after the
 * instance reads its saved session, an action held across `switchChain`, the access token that
 * the relay route receives, the access token of the owner's account read during a refresh, the
 * passkey owner of a coordinated transaction, the hold of a registration across two instances on one
 * shared store, the machine of a retry's screen, and the machine of the hold of a registration.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Consumers from 'node:stream/consumers'
import * as V8 from 'node:v8'
import * as Vm from 'node:vm'
import { PGlite } from '@electric-sql/pglite'
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { AbortController as NativeAbortController } from 'abort-controller'
import {
  AbiError,
  AbiFunction,
  Address,
  Base64,
  Hex,
  P256,
  Secp256k1,
} from 'ox'
import { KeyAuthorization, TxEnvelopeTempo } from 'ox/tempo'
import {
  type BaseError,
  RpcRequestError,
  custom,
  decodeFunctionData,
  defineChain,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  http,
  multicall3Abi,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import * as TempoViem from 'viem/tempo'
import { Abis, type Account, Actions, Addresses } from 'viem/tempo'
import { tempo } from 'viem/tempo/chains'
import * as Tokens from 'viem/tokens'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import {
  createActor,
  fromCallback,
  fromPromise,
  getNextSnapshot,
  initialTransition,
  SimulatedClock,
  waitFor,
} from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Accounts from '../Accounts.js'
import * as AccessKey from '../internal/AccessKey.js'
import * as Lock from '../internal/Lock.js'
import * as SignIn from '../internal/SignIn.js'
import * as TempoAccount from '../internal/TempoAccount.js'
import * as ViemSettings from '../internal/ViemSettings.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import * as File from '../stores/File.js'
import { dialog } from '../test/dialog.js'
import { backend } from './backend.js'
import { device } from './device.js'
import { machines, viem } from './viem.js'

describe('viem', () => {
  test('exports no key of its settings, which `accounts/plugins/viem` would publish with each export of the module', async () => {
    const module = await import('./viem.js')

    const keys = Object.entries(module)
      .filter(([, value]) => typeof value === 'symbol')
      .map(([key]) => key)

    expect(keys).toMatchInlineSnapshot(`[]`)
  })

  test('rejects a transaction with AccountChangedError when the session changes to another account during its fill', async () => {
    const store = Store.memory()
    const owners = {
      x: Secp256k1.randomPrivateKey(),
      y: Secp256k1.randomPrivateKey(),
    }
    const names = new Map(
      Object.entries(owners).map(([name, owner]) => [
        TempoViem.Account.fromSecp256k1(owner).address.toLowerCase(),
        name,
      ]),
    )
    const name = (address: unknown) =>
      names.get(String(address).toLowerCase()) ?? String(address)
    const fills: string[] = []
    const sent: { nonce: string; signer: string }[] = []
    // What the node runs while it holds the next fill.
    let during: (() => Promise<void>) | undefined
    const transport = custom({
      async request(args: { method: string; params?: unknown }) {
        const [first] = (args.params ?? []) as readonly unknown[]
        if (args.method === 'eth_chainId') return '0xa5bf'
        if (args.method === 'eth_fillTransaction') {
          const request = first as Record<string, unknown>
          fills.push(name(request.from))
          const hook = during
          during = undefined
          await hook?.()
          return {
            raw: '0x',
            tx: {
              ...request,
              chainId: '0xa5bf',
              gas: '0x186a0',
              maxFeePerGas: '0x3b9aca00',
              maxPriorityFeePerGas: '0x1',
              nonce: request.nonce ?? '0x7',
              nonceKey: request.nonceKey ?? '0x0',
              type: '0x76',
            },
          }
        }
        if (
          args.method === 'eth_sendRawTransaction' ||
          args.method === 'eth_sendRawTransactionSync'
        ) {
          const envelope = TxEnvelopeTempo.deserialize(
            first as TxEnvelopeTempo.Serialized,
          )
          const signature = envelope.signature as
            | { userAddress?: string | undefined }
            | undefined
          sent.push({
            nonce: String(envelope.nonce),
            signer: name(signature?.userAddress),
          })
          const hash = `0x${'11'.repeat(32)}`
          if (args.method === 'eth_sendRawTransaction') return hash
          // The receipt of the first transaction, which registers the access key.
          return {
            blockHash: `0x${'22'.repeat(32)}`,
            blockNumber: '0x1',
            contractAddress: null,
            cumulativeGasUsed: '0x5208',
            effectiveGasPrice: '0x1',
            from: signature?.userAddress,
            gasUsed: '0x5208',
            logs: [],
            logsBloom: `0x${'00'.repeat(256)}`,
            status: '0x1',
            to: '0x00000000000000000000000000000000000000aa',
            transactionHash: hash,
            transactionIndex: '0x0',
            type: '0x76',
          }
        }
        throw new Error(`Unexpected request: ${args.method}`)
      },
    })
    const create = (owner: `0x${string}`) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [
          dialog({ privateKey: owner }),
          viem({ retry: false, transport }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create(owners.x)
    const other = create(owners.y)
    const calls = [
      { data: '0x', to: '0x00000000000000000000000000000000000000aa' },
    ] as const
    const feeToken = '0x20c0000000000000000000000000000000000001'
    const send = (request: object = { calls, feeToken }) =>
      accounts.viem.sendTransaction(request as never).then(
        () => 'sent',
        (error: unknown) => {
          const cause = (error as BaseError).walk?.(
            (entry) =>
              (entry as Error).name === 'Plugins.viem.AccountChangedError',
          )
          return ((cause ?? error) as Error).name
        },
      )
    await accounts.dialog.signIn()
    // The first transaction registers the access key, so no later fill carries its authorization.
    await accounts.viem.sendTransactionSync({ calls, feeToken })

    const control = await send()
    // Another instance on the same store signs in another user, whose session this instance adopts
    // while the node holds the fill.
    during = async () => {
      await other.dialog.signIn()
      await expect.poll(() => name(accounts.viem.account.address)).toBe('y')
    }
    const changed = await send()
    // An app prepares a transaction, then sends the prepared request, which holds the account that
    // the preparation bound.
    const prepared = await send(
      await accounts.viem.prepareTransactionRequest({ calls, feeToken }),
    )
    // The earlier user signs in again and prepares a transaction, then the session changes to the
    // other user before the send.
    await accounts.dialog.signIn()
    await expect.poll(() => name(accounts.viem.account.address)).toBe('x')
    const request = await accounts.viem.prepareTransactionRequest({
      calls,
      feeToken,
    })
    await other.dialog.signIn()
    await expect.poll(() => name(accounts.viem.account.address)).toBe('y')
    const stale = await send(request)
    // The user prepares a transaction, then signs out before the send.
    const ended = await accounts.viem.prepareTransactionRequest({
      calls,
      feeToken,
    })
    await other.signOut()
    await expect
      .poll(() => accounts.session.status.get().status)
      .toBe('signedOut')
    const signedOut = await accounts.viem
      .sendTransaction(ended as never)
      .catch((error: unknown) => (error as Error).name)

    expect({ changed, control, fills, prepared, sent, signedOut, stale })
      .toMatchInlineSnapshot(`
        {
          "changed": "Plugins.viem.AccountChangedError",
          "control": "sent",
          "fills": [
            "x",
            "x",
            "x",
            "y",
            "y",
            "x",
            "y",
          ],
          "prepared": "sent",
          "sent": [
            {
              "nonce": "7",
              "signer": "x",
            },
            {
              "nonce": "7",
              "signer": "x",
            },
            {
              "nonce": "7",
              "signer": "y",
            },
          ],
          "signedOut": "Accounts.SignedOutError",
          "stale": "Plugins.viem.AccountChangedError",
        }
      `)
  })

  test('records a registration that one of two overlapping reads of the chain confirms, and reads the access key that the transaction registers', async () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [viem({ transport: http('http://127.0.0.1:9') })],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const { registrations } = accounts.viem[
      ViemSettings.settings as never
    ] as unknown as viem.Settings
    const owner = TempoViem.Account.fromSecp256k1(Secp256k1.randomPrivateKey())
    const accessKey = TempoViem.Account.fromSecp256k1(
      Secp256k1.randomPrivateKey(),
      {
        access: owner,
        keyAuthorizationManager: {
          get: () => Promise.resolve(undefined),
          remove: () => Promise.resolve(),
          set: () => Promise.resolve(),
        },
      },
    )
    const keyAuthorization = await owner.signKeyAuthorization(accessKey, {
      chainId: 42431n,
    })
    const account = registrations.track(accessKey)
    const sign = (nonce: number) =>
      account.signTransaction({
        calls: [{ to: owner.address }],
        chainId: 42431,
        keyAuthorization,
        nonce,
        type: 'tempo',
      } as never)
    const [first, second] = await Promise.all([sign(1), sign(2)])
    const reads: string[] = []
    let confirm = (_held: boolean) => {}

    registrations.landed(first, (key) => {
      reads.push(key)
      return new Promise((resolve) => {
        confirm = resolve
      })
    })
    // The second read ends first, and finds no registration.
    registrations.landed(second, (key) => {
      reads.push(key)
      return Promise.resolve(false)
    })
    // The callbacks of the second read run before the next payment starts.
    for (let index = 0; index < 10; index++) await Promise.resolve()
    const turn = registrations.turn({
      accessKey: accessKey.accessKeyAddress,
      address: owner.address,
      chainId: 42431,
    })
    for (let index = 0; index < 10; index++) await Promise.resolve()
    confirm(true)

    expect(await turn).toMatchInlineSnapshot(`undefined`)
    expect(
      reads.map((key) =>
        Address.isEqual(key as never, accessKey.accessKeyAddress),
      ),
    ).toMatchInlineSnapshot(`
      [
        true,
        true,
      ]
    `)
  })

  test('holds the first fill of an access key, which carries its authorization, across two instances on one shared store, such as two runs of a CLI on `Store.file`, until its transaction lands', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    // The node holds the receipt of the first instance's transaction until the second instance
    // starts its own.
    let land = () => {}
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })
    const a = sharedInstance({ landed, log, name: 'a', owner, path })
    await a.dialog.signIn()
    const b = sharedInstance({ log, name: 'b', owner, path })
    await b.session.get()

    const first = a.viem.sendTransactionSync(transaction)
    await expect.poll(() => log.includes('a:send')).toBe(true)
    const second = b.viem.sendTransactionSync(transaction)
    await expect
      .poll(
        async () =>
          log.some((entry) => entry.startsWith('b:')) || (await claimWaits()),
      )
      .toBe(true)
    land()
    await Promise.all([first, second])

    expect(log).toMatchInlineSnapshot(`
      [
        "a:lock",
        "a:locked",
        "a:fill:authorization",
        "a:send",
        "a:receipt",
        "b:fill:none",
        "b:send",
        "b:receipt",
      ]
    `)
  })

  test('fills an expiring transaction once without the authorization, across two instances on one shared store, such as two charges of a server on one `Store.memory`, after a wait for the transaction that registered the access key', async () => {
    const log = await contended({ nonceKey: 'expiring' })

    expect(log).toMatchInlineSnapshot(`
      [
        "a:lock",
        "a:locked",
        "a:fill:authorization",
        "a:send",
        "b:lock",
        "a:receipt",
        "b:locked",
        "b:fill:none",
        "b:send",
        "b:receipt",
      ]
    `)
  })

  test('leaves the fill of a nonce key that two instances share to the node, across two instances on one shared store, after the same wait', async () => {
    const log = await contended({ nonceKey: 1n })

    expect(log.filter((entry) => entry.startsWith('b:fill')))
      .toMatchInlineSnapshot(`
        [
          "b:fill:authorization",
        ]
      `)
  })

  test('leaves the fill to the node, across two instances on one shared store, when the first read of the mark failed, since the mark can be older than a reset of a local chain', async () => {
    const log = await contended({ failsFirstRead: true, nonceKey: 'expiring' })

    expect(log.filter((entry) => entry.startsWith('b:fill')))
      .toMatchInlineSnapshot(`
        [
          "b:fill:authorization",
        ]
      `)
  })

  test('holds the first fill of an access key across two instances on one origin whose store has no `lock`, such as two tabs on the default store, until its transaction lands', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    // The node holds the receipt of the first instance's transaction until the second instance
    // fills its own, or waits for the Web Lock of the registration.
    let land = () => {}
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })
    const a = sharedInstance({
      landed,
      lock: false,
      log,
      name: 'a',
      owner,
      path,
    })
    await a.dialog.signIn()
    const b = sharedInstance({ lock: false, log, name: 'b', owner, path })
    await b.session.get()

    const first = a.viem.sendTransactionSync(transaction)
    await expect.poll(() => log.includes('a:send')).toBe(true)
    const second = b.viem.sendTransactionSync(transaction)
    await expect
      .poll(async () => {
        const { pending } = await navigator.locks.query()
        return (
          log.some((entry) => entry.startsWith('b:')) ||
          pending?.some((lock) => lock.name?.endsWith(':hold')) ||
          (await claimWaits())
        )
      })
      .toBe(true)
    land()
    await Promise.all([first, second])

    expect(log).toMatchInlineSnapshot(`
      [
        "a:fill:authorization",
        "a:send",
        "a:receipt",
        "b:fill:none",
        "b:send",
        "b:receipt",
      ]
    `)
  })

  test('fills the first transaction of a second instance without the authorization once another instance on the store registered the access key', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const store = Store.memory()
    const a = sharedInstance({ log, name: 'a', owner, store })
    await a.dialog.signIn()
    const b = sharedInstance({ log, name: 'b', owner, store })
    // The second instance reads the store before the chain registers the access key.
    await b.session.get()

    await a.viem.sendTransactionSync(transaction)
    await b.viem.sendTransactionSync(transaction)

    expect(log).toMatchInlineSnapshot(`
      [
        "a:lock",
        "a:locked",
        "a:fill:authorization",
        "a:send",
        "a:receipt",
        "b:fill:none",
        "b:send",
        "b:receipt",
      ]
    `)
  })

  test('attaches no authorization after a change of the access key, in the instance, in another live instance, and in a later one', async () => {
    const log: string[] = []
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    const a = sharedInstance({ log, name: 'a', owner, store })
    const b = sharedInstance({ log, name: 'b', owner, store })
    await a.dialog.signIn()
    await b.session.get()
    const accessKey = (await a.session.get())!.accessKey!
    const { registrations } = a.viem[
      ViemSettings.settings as never
    ] as unknown as viem.Settings
    const key = {
      accessKey: accessKey.keyAuthorization.keyId,
      address: accessKey.account,
      chainId: accessKey.chainId,
    }
    const token = Tokens.pathusd(42431).address

    registrations.change(key, { limits: [{ limit: 50_000_000n, token }] })
    // A change of the scopes alone keeps the limits of the earlier change.
    registrations.change(key, {})
    await a.viem.sendTransactionSync(transaction)
    await b.viem.sendTransactionSync(transaction)
    const c = sharedInstance({ log, name: 'c', owner, store })
    await c.session.get()
    await c.viem.sendTransactionSync(transaction)

    const name = `tempo-id:registered:${JSON.stringify([42431, key.address.toLowerCase(), key.accessKey.toLowerCase()])}`
    expect(log.filter((entry) => entry.includes(':fill:')))
      .toMatchInlineSnapshot(`
        [
          "a:fill:none",
          "b:fill:none",
          "c:fill:none",
        ]
      `)
    expect(await store.getItem(name)).toMatchInlineSnapshot(
      { expiresAt: expect.any(Number) },
      `
      {
        "expiresAt": Any<Number>,
        "limits": [
          {
            "limit": "0x2faf080",
            "token": "0x20c0000000000000000000000000000000000000",
          },
        ],
      }
    `,
    )
  })

  test('keeps the limits of an earlier change that the store holds at a change of another token during the first read of the store', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    const a = sharedInstance({ log: [], name: 'a', owner, store })
    await a.dialog.signIn()
    const accessKey = (await a.session.get())!.accessKey!
    const key = {
      accessKey: accessKey.keyAuthorization.keyId,
      address: accessKey.account,
      chainId: accessKey.chainId,
    }
    const name = `tempo-id:registered:${JSON.stringify([42431, key.address.toLowerCase(), key.accessKey.toLowerCase()])}`
    const earlier = Tokens.pathusd(42431).address
    const later = Tokens.alphausd(42431).address
    await store.setItem(name, {
      expiresAt: 0,
      limits: [{ limit: '0x2faf080', token: earlier }],
    })
    const read = Promise.withResolvers<void>()
    const b = sharedInstance({
      log: [],
      name: 'b',
      owner,
      store: Store.from({
        ...store,
        async getItem(key) {
          if (key === name) await read.promise
          return store.getItem(key)
        },
      }),
    })
    await b.session.get()
    const { registrations } = b.viem[
      ViemSettings.settings as never
    ] as unknown as viem.Settings

    registrations.change(key, { limits: [{ limit: 1_000_000n, token: later }] })
    read.resolve()

    await expect
      .poll(async () => {
        const mark = (await store.getItem(name)) as {
          limits: readonly { limit: string }[]
        }
        return mark.limits.map((entry) => entry.limit)
      })
      .toEqual(['0xf4240', '0x2faf080'])
  })

  test('keeps the stored limits of an earlier change when the read before a write fails, and joins them at the next write', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const store = Store.memory()
    const a = sharedInstance({ log: [], name: 'a', owner, store })
    await a.dialog.signIn()
    const accessKey = (await a.session.get())!.accessKey!
    const key = {
      accessKey: accessKey.keyAuthorization.keyId,
      address: accessKey.account,
      chainId: accessKey.chainId,
    }
    const name = `tempo-id:registered:${JSON.stringify([42431, key.address.toLowerCase(), key.accessKey.toLowerCase()])}`
    await store.setItem(name, {
      expiresAt: 0,
      limits: [{ limit: '0x2faf080', token: Tokens.pathusd(42431).address }],
    })
    // The reads of the mark fail until `recover`, such as while a remote store is unreachable.
    let failing = true
    let failed = 0
    const b = sharedInstance({
      log: [],
      name: 'b',
      owner,
      store: Store.from({
        ...store,
        async getItem(key) {
          if (key === name && failing) {
            failed++
            throw new Error('The store is unreachable.')
          }
          return store.getItem(key)
        },
      }),
    })
    await b.session.get()
    const { registrations } = b.viem[
      ViemSettings.settings as never
    ] as unknown as viem.Settings

    registrations.change(key, {
      limits: [{ limit: 1_000_000n, token: Tokens.alphausd(42431).address }],
    })
    await expect.poll(() => failed).toBe(2)
    failing = false
    registrations.change(key, {
      limits: [
        {
          limit: 2_000_000n,
          token: '0x20c0000000000000000000000000000000000002',
        },
      ],
    })

    await expect
      .poll(async () => {
        const mark = (await store.getItem(name)) as {
          limits: readonly { limit: string }[]
        }
        return mark.limits.map((entry) => entry.limit)
      })
      .toEqual(['0x1e8480', '0x2faf080', '0xf4240'])
  })

  test('joins the limits of a message with the limits of an earlier change, and leaves out a malformed limit', async () => {
    const store = Store.memory()
    const accounts = sharedInstance({
      log: [],
      name: 'a',
      owner: Secp256k1.randomPrivateKey(),
      store,
    })
    await accounts.dialog.signIn()
    const accessKey = (await accounts.session.get())!.accessKey!
    const key = {
      accessKey: accessKey.keyAuthorization.keyId,
      address: accessKey.account,
      chainId: accessKey.chainId,
    }
    const name = `tempo-id:registered:${JSON.stringify([42431, key.address.toLowerCase(), key.accessKey.toLowerCase()])}`
    const { registrations } = accounts.viem[
      ViemSettings.settings as never
    ] as unknown as viem.Settings
    registrations.change(key, {
      limits: [{ limit: 1_000_000n, token: Tokens.pathusd(42431).address }],
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()
    const received: unknown[] = []
    const observer = store.connect!(name, (message) => received.push(message))
    const post = store.connect!(name, () => {})

    post({
      expiresAt: 0,
      limits: [
        null,
        { limit: '1', token: Tokens.pathusd(42431).address },
        { limit: '0x1', token: 'ousd' },
        { limit: '0x2', token: Tokens.alphausd(42431).address },
      ],
    })
    await expect.poll(() => received.length).toBe(1)
    await store.removeItem(name)
    // The next mark writes the limits that the instance holds.
    registrations.change(key, {})

    expect(typeof observer).toMatchInlineSnapshot(`"function"`)
    await expect
      .poll(async () => {
        const mark = (await store.getItem(name)) as
          | { limits: readonly { limit: string }[] }
          | undefined
        return mark?.limits.map((entry) => entry.limit)
      })
      .toEqual(['0x2', '0xf4240'])
  })

  test('posts only the limits that a change sets, so a live instance keeps its newer limits of other tokens', async () => {
    const store = Store.memory()
    const accounts = sharedInstance({
      log: [],
      name: 'a',
      owner: Secp256k1.randomPrivateKey(),
      store,
    })
    await accounts.dialog.signIn()
    const accessKey = (await accounts.session.get())!.accessKey!
    const key = {
      accessKey: accessKey.keyAuthorization.keyId,
      address: accessKey.account,
      chainId: accessKey.chainId,
    }
    const name = `tempo-id:registered:${JSON.stringify([42431, key.address.toLowerCase(), key.accessKey.toLowerCase()])}`
    const { registrations } = accounts.viem[
      ViemSettings.settings as never
    ] as unknown as viem.Settings
    registrations.change(key, {
      limits: [{ limit: 1_000_000n, token: Tokens.pathusd(42431).address }],
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()
    const received: unknown[] = []
    store.connect!(name, (message) => received.push(message))

    registrations.change(key, {
      limits: [{ limit: 2_000_000n, token: Tokens.alphausd(42431).address }],
    })
    await expect.poll(() => received.length).toBe(1)

    expect(received[0]).toMatchInlineSnapshot(
      { expiresAt: expect.any(Number) },
      `
      {
        "expiresAt": Any<Number>,
        "limits": [
          {
            "limit": "0x1e8480",
            "token": "0x20c0000000000000000000000000000000000001",
          },
        ],
      }
    `,
    )
  })

  test('keeps the authorization of the first transaction after a message without an expiry at the topic of its registration', async () => {
    const log: string[] = []
    const store = Store.memory()
    const topics: string[] = []
    const accounts = sharedInstance({
      log,
      name: 'a',
      owner: Secp256k1.randomPrivateKey(),
      store: Store.from({
        ...store,
        connect: (key, listener) => {
          topics.push(key)
          return store.connect!(key, listener)
        },
      }),
    })
    await accounts.dialog.signIn()
    const topic = topics.find((key) => key.startsWith('tempo-id:registered:'))!
    const received: unknown[] = []
    const observer = store.connect!(topic, (message) => received.push(message))
    const post = store.connect!(topic, () => {})

    for (const message of [null, undefined, 'registered', {}]) post(message)
    // The observer connected last, so the instance received each message once the observer did.
    await expect.poll(() => received.length).toBe(4)
    await accounts.viem.sendTransactionSync(transaction)

    expect(typeof observer).toMatchInlineSnapshot(`"function"`)
    expect(log).toMatchInlineSnapshot(`
      [
        "a:lock",
        "a:locked",
        "a:fill:authorization",
        "a:send",
        "a:receipt",
      ]
    `)
  })

  test('resolves a landed transaction, and marks its registration, on a store whose post of the registration throws', async () => {
    const log: string[] = []
    const store = Store.memory()
    const accounts = sharedInstance({
      log,
      name: 'a',
      owner: Secp256k1.randomPrivateKey(),
      store: Store.from({
        ...store,
        connect: (key, listener) =>
          key.startsWith('tempo-id:registered:')
            ? () => {
                throw new Error('The channel closed.')
              }
            : store.connect!(key, listener),
      }),
    })
    await accounts.dialog.signIn()

    const { status } = await accounts.viem.sendTransactionSync(transaction)
    await accounts.viem.sendTransactionSync(transaction)

    expect({ log, status }).toMatchInlineSnapshot(`
      {
        "log": [
          "a:lock",
          "a:locked",
          "a:fill:authorization",
          "a:send",
          "a:receipt",
          "a:fill:none",
          "a:send",
          "a:receipt",
        ],
        "status": "success",
      }
    `)
  })

  test("attaches a new access key's authorization in a second instance after another instance registered the earlier access key", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const store = Store.memory()
    const a = sharedInstance({ log, name: 'a', owner, store })
    const b = sharedInstance({ log, name: 'b', owner, store })
    await a.dialog.signIn()
    await b.session.get()
    await a.viem.sendTransactionSync(transaction)
    log.length = 0

    // The sign-in replaces the access key, which the chain does not hold yet.
    await b.dialog.signIn()
    await b.viem.sendTransactionSync(transaction)

    expect(log).toMatchInlineSnapshot(`
      [
        "b:lock",
        "b:locked",
        "b:fill:authorization",
        "b:send",
        "b:receipt",
      ]
    `)
  })

  test('waits for the lock of a registration that another process holds, and fills only once it ends the lock', async () => {
    const { accounts, hold } = await stalled()
    const release = await hold()

    const sent = accounts.viem.sendTransactionSync(transaction)
    // The machine tests of `machines.hold` show that the wait outlasts a turn, up to the longest
    // hold of another process.
    await expect.poll(() => log(accounts)).toContain('a:lock')
    const before = [...log(accounts)]
    await release()
    await sent

    expect({ before, after: log(accounts) }).toMatchInlineSnapshot(`
      {
        "after": [
          "a:lock",
          "a:locked",
          "a:fill:authorization",
          "a:send",
          "a:receipt",
        ],
        "before": [
          "a:lock",
        ],
      }
    `)
  }, 30_000)

  test('takes the lock of a registration once for two fills of one instance, whose second waits for the hold in memory', async () => {
    const { accounts, hold } = await stalled()
    const release = await hold()

    const sent = [
      accounts.viem.sendTransactionSync(transaction),
      accounts.viem.sendTransactionSync(transaction),
    ]
    // A second fill that took the lock of the store too would log its own `a:lock` before the
    // first fill holds the lock, which the log after the release shows.
    await expect.poll(() => log(accounts)).toContain('a:lock')
    const before = [...log(accounts)]
    await release()
    await Promise.all(sent)

    expect({ before, after: log(accounts) }).toMatchInlineSnapshot(`
      {
        "after": [
          "a:lock",
          "a:locked",
          "a:fill:authorization",
          "a:send",
          "a:receipt",
          "a:fill:none",
          "a:send",
          "a:receipt",
        ],
        "before": [
          "a:lock",
        ],
      }
    `)
  }, 30_000)

  test('fills a second transaction of one instance, which waited for the hold of the first, without the authorization that the first registered', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const log: string[] = []
    let land = () => {}
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })
    const accounts = sharedInstance({
      landed,
      log,
      name: 'a',
      owner: Secp256k1.randomPrivateKey(),
      path: Path.join(directory, 'store.json'),
    })
    await accounts.dialog.signIn()

    const first = accounts.viem.sendTransactionSync(transaction)
    await expect.poll(() => log.includes('a:send')).toBe(true)
    const second = accounts.viem.sendTransactionSync(transaction)
    land()
    const results = await Promise.allSettled([first, second])

    expect({
      log,
      statuses: results.map((result) => result.status),
    }).toMatchInlineSnapshot(`
      {
        "log": [
          "a:lock",
          "a:locked",
          "a:fill:authorization",
          "a:send",
          "a:receipt",
          "a:fill:none",
          "a:send",
          "a:receipt",
        ],
        "statuses": [
          "fulfilled",
          "fulfilled",
        ],
      }
    `)
  })

  test('waits for the claim of the protocol nonce of another instance on the origin, such as one of another tab, until its transfer lands, then takes the next protocol nonce', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const nonceKeys: string[] = []
    let land = () => {}
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })
    const b = sharedInstance({ log, name: 'b', nonceKeys, owner, path })
    await b.dialog.signIn()
    // The chain registers the access key, so no later transaction waits for its registration.
    await b.viem.sendTransactionSync(transaction)
    const a = sharedInstance({ landed, log, name: 'a', nonceKeys, owner, path })
    await a.session.get()

    const first = a.viem.sendTransactionSync(transaction)
    await expect.poll(() => log.includes('a:send')).toBe(true)
    log.length = 0
    const second = b.viem.sendTransactionSync(transaction)
    await expect.poll(claimWaits).toBe(true)
    land()
    await Promise.all([first, second])
    await b.viem.sendTransactionSync(transaction)

    expect({ log, nonceKeys }).toMatchInlineSnapshot(`
      {
        "log": [
          "a:receipt",
          "b:fill:none",
          "b:send",
          "b:receipt",
          "b:fill:none",
          "b:send",
          "b:receipt",
        ],
        "nonceKeys": [
          "b:protocol",
          "a:protocol",
          "b:protocol",
          "b:protocol",
        ],
      }
    `)
  })

  test('pay ends its wait for the claim of the protocol nonce of another instance on the origin, or its own claim, once its signal aborts', async () => {
    const token = '0x20c0000000000000000000000000000000000000'

    /** Pays with a signal that aborts `at` a step, then returns the claims that stay. */
    async function pay(at: 'second preparation' | 'wait') {
      const controller = new AbortController()
      const cancel = () =>
        controller.abort(new Error('The app cancelled the payment.'))
      const sent: string[] = []
      const store = Store.memory()
      const owner = Secp256k1.randomPrivateKey()
      const session = Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          // A transfer of the whole limit prepares once for the check of the fee payer, and once for
          // the send.
          limits: [{ limit: 1_000_000n, token }],
          owner,
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      })
      await store.setItem(
        'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",4217]',
        { state: { session }, version: 0 },
      )
      const [prepare, runs] = tempo.prepareTransactionRequest
      let preparations = 0
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'tempo-example-mobile',
        plugins: [
          viem({
            chain: defineChain({
              ...tempo,
              prepareTransactionRequest: [
                (request, args) => {
                  if (args.phase === 'beforeFillTransaction') {
                    preparations += 1
                    if (at === 'second preparation' && preparations === 2)
                      cancel()
                  }
                  return prepare(request, args)
                },
                runs,
              ],
            }),
            transport: payTransport({ sent, sponsored: true }),
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
      await accounts.session.get()
      const address = Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      )
      const name = `tempo-id:nonce:4217:${address.toLowerCase()}`
      const { locks } = globalThis.navigator
      /** Returns how many requests for the claim hold it, and how many wait. */
      const claims = async () => {
        const { held = [], pending = [] } = await locks.query()
        const count = (list: readonly LockInfo[]) =>
          list.filter((lock) => lock.name === name).length
        return { held: count(held), pending: count(pending) }
      }

      // The claim of another tab.
      const other = Promise.withResolvers<void>()
      const claimed = Promise.withResolvers<void>()
      if (at === 'wait') {
        void locks.request(name, () => {
          claimed.resolve()
          return other.promise
        })
        await claimed.promise
      }
      let error: string | undefined
      void accounts
        .pay({
          amount: '1',
          signal: controller.signal,
          to: '0x0000000000000000000000000000000000000001',
          token,
        })
        .then(
          () => {
            error = 'sent'
          },
          (reason: unknown) => {
            error = String(reason)
          },
        )
      if (at === 'wait') {
        await expect.poll(claims).toEqual({ held: 1, pending: 1 })
        cancel()
      }
      await expect.poll(() => error).toBeDefined()
      const methods = sent.splice(0)
      // Node.js lists an aborted request as pending until the holder ends.
      await expect.poll(claims).toMatchObject({ held: at === 'wait' ? 1 : 0 })
      other.resolve()
      await accounts.pay({
        amount: '1',
        to: '0x0000000000000000000000000000000000000001',
        token,
      })
      return { error, methods, next: sent }
    }

    expect({
      'second preparation': await pay('second preparation'),
      wait: await pay('wait'),
    }).toMatchInlineSnapshot(`
      {
        "second preparation": {
          "error": "Error: The app cancelled the payment.",
          "methods": [
            "eth_fillTransaction",
          ],
          "next": [
            "eth_fillTransaction",
            "eth_sendRawTransactionSync",
            "feePayerSignature",
          ],
        },
        "wait": {
          "error": "Error: The app cancelled the payment.",
          "methods": [],
          "next": [
            "eth_fillTransaction",
            "eth_sendRawTransactionSync",
            "feePayerSignature",
          ],
        },
      }
    `)
  })

  test('lands the transfers that two processes on one `Store.file` send at once, such as two runs of a CLI, with one protocol nonce after the other', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    // The node counts the protocol nonce of the account, and refuses a transaction of an earlier one.
    let nonce = 0
    const fills: { nonce: number; nonceKey: string }[] = []
    const node = Http.createServer((request, response) => {
      void (async () => {
        const { id, method, params } = (await Consumers.json(request)) as {
          id: number
          method: string
          params: readonly [unknown]
        }
        const answer = (body: object) =>
          response
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ id, jsonrpc: '2.0', ...body }))
        if (method === 'eth_chainId') return answer({ result: '0xa5bf' })
        if (method === 'eth_fillTransaction') {
          const [transaction] = params as readonly [{ nonceKey?: string }]
          const { nonceKey = '0x0' } = transaction
          fills.push({ nonce, nonceKey })
          return answer({
            result: {
              raw: '0x',
              tx: {
                ...transaction,
                chainId: '0xa5bf',
                gas: '0x186a0',
                maxFeePerGas: '0x3b9aca00',
                maxPriorityFeePerGas: '0x1',
                nonce: Hex.fromNumber(nonce),
                nonceKey,
                type: '0x76',
              },
            },
          })
        }
        const [serialized] = params as readonly [TxEnvelopeTempo.Serialized]
        const envelope = TxEnvelopeTempo.deserialize(serialized)
        // The time of a block, in which the other process fills its transfer unless it waits.
        await new Promise((resolve) => setTimeout(resolve, 300))
        if (Number(envelope.nonce ?? 0n) !== nonce)
          return answer({ error: { code: -32000, message: 'nonce too low' } })
        nonce++
        answer({
          result: {
            blockHash: `0x${'22'.repeat(32)}`,
            blockNumber: '0x1',
            contractAddress: null,
            cumulativeGasUsed: '0x5208',
            effectiveGasPrice: '0x1',
            from: `0x${'33'.repeat(20)}`,
            gasUsed: '0x5208',
            logs: [],
            logsBloom: `0x${'00'.repeat(256)}`,
            status: '0x1',
            to: transaction.calls[0].to,
            transactionHash: `0x${'11'.repeat(32)}`,
            transactionIndex: '0x0',
            type: '0x76',
          },
        })
      })()
    })
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => node.close(() => resolve())),
    )
    const url = `http://127.0.0.1:${(node.address() as { port: number }).port}`
    await File.create(path).setItem(
      'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",42431]',
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 42431,
              owner: Secp256k1.randomPrivateKey(),
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // Each process runs Node with its global `navigator`, whose Web Locks span only that process.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      splitting: false,
      stdin: {
        contents: [
          "import * as Fs from 'node:fs/promises'",
          "import * as Path from 'node:path'",
          "import { http } from 'viem'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Store from '../Store.ts'",
          "import { viem } from './viem.ts'",
          `const path = ${JSON.stringify(path)}`,
          'const accounts = Accounts.create({',
          '  chain: 42431,',
          "  clientId: 'cli:acme-example',",
          `  plugins: [viem({ transport: http(${JSON.stringify(url)}) })],`,
          '  store: Store.file(path),',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await accounts.session.get()',
          'const send = () => accounts.viem.sendTransactionSync({',
          `  ...${JSON.stringify(transaction)},`,
          // An explicit nonce key of 0 names the protocol nonce too.
          "  ...(process.argv.includes('zero') && { nonceKey: 0n }),",
          '}).then((receipt) => receipt.status, (error) => error.shortMessage)',
          // The first transaction registers the access key, so no later one carries its authorization.
          "if (process.argv.includes('register')) await send()",
          'else {',
          // Both processes send once both hold the stored session. The wait ends after 10 seconds.
          "  await Fs.writeFile(Path.join(Path.dirname(path), 'ready-' + crypto.randomUUID()), '')",
          '  for (let attempt = 0; ; attempt++) {',
          "    const ready = (await Fs.readdir(Path.dirname(path))).filter((name) => name.startsWith('ready-'))",
          '    if (ready.length === 2) break',
          "    if (attempt > 1_000) throw new Error('The other process never loaded the session.')",
          '    await new Promise((resolve) => setTimeout(resolve, 10))',
          '  }',
          '  console.log(await send())',
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const run = (...args: readonly string[]) =>
      new Promise<string>((resolve, reject) => {
        const child = ChildProcess.spawn(process.execPath, [
          '--input-type=module',
          '-',
          ...args,
        ])
        let stderr = ''
        let stdout = ''
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString()
        })
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString()
        })
        child.on('close', (code) => {
          if (code === 0) resolve(stdout.trim())
          else reject(new Error(stderr))
        })
        child.stdin.end(output.outputFiles[0]!.text)
      })
    await run('register')
    fills.length = 0

    const results = await Promise.all([run(), run()])
    for (const name of await Fs.readdir(directory))
      if (name.startsWith('ready-')) await Fs.rm(Path.join(directory, name))
    const zero = await Promise.all([run('zero'), run('zero')])
    const locks = (await Fs.readdir(directory)).filter((name) =>
      name.endsWith('.lock'),
    )

    expect({ fills, locks, results, zero }).toMatchInlineSnapshot(`
      {
        "fills": [
          {
            "nonce": 1,
            "nonceKey": "0x0",
          },
          {
            "nonce": 2,
            "nonceKey": "0x0",
          },
          {
            "nonce": 3,
            "nonceKey": "0x0",
          },
          {
            "nonce": 4,
            "nonceKey": "0x0",
          },
        ],
        "locks": [],
        "results": [
          "success",
          "success",
        ],
        "zero": [
          "success",
          "success",
        ],
      }
    `)
  }, 60_000)

  test('keeps the claim of the protocol nonce at the end of a transfer of its own nonce key or of an explicit nonce, so another instance on the origin still waits for it', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const nonceKeys: string[] = []
    let land = () => {}
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })
    const b = sharedInstance({ log, name: 'b', nonceKeys, owner, path })
    await b.dialog.signIn()
    await b.viem.sendTransactionSync(transaction)
    // The node holds only the receipt of the second transfer. The first one makes the access key
    // known as registered to the instance, so no later fill waits for a registration.
    const receipts = [undefined, landed]
    const a = sharedInstance({
      get landed() {
        return receipts.shift()
      },
      log,
      name: 'a',
      nonceKeys,
      owner,
      path,
    })
    await a.session.get()

    await a.viem.sendTransactionSync(transaction)
    const held = a.viem.sendTransactionSync(transaction)
    await expect
      .poll(() => log.filter((entry) => entry === 'a:send').length)
      .toBe(2)
    await a.viem.sendTransactionSync({ ...transaction, nonceKey: 5n })
    await a.viem.sendTransactionSync({ ...transaction, nonce: 9 })
    log.length = 0
    const next = b.viem.sendTransactionSync(transaction)
    await expect
      .poll(async () => (await claimWaits()) || log.includes('b:send'))
      .toBe(true)
    land()
    await Promise.all([held, next])

    expect({ log, nonceKeys }).toMatchInlineSnapshot(`
      {
        "log": [
          "a:receipt",
          "b:fill:none",
          "b:send",
          "b:receipt",
        ],
        "nonceKeys": [
          "b:protocol",
          "a:protocol",
          "a:protocol",
          "a:0x5",
          "a:protocol",
          "b:protocol",
        ],
      }
    `)
  })

  test('takes the protocol nonce again after two transfers at once that become valid later, to which Viem gives an expiring nonce', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const nonceKeys: string[] = []
    const a = sharedInstance({ log, name: 'a', nonceKeys, owner, path })
    await a.dialog.signIn()
    // The chain registers the access key, so no later transaction waits for its registration.
    await a.viem.sendTransactionSync(transaction)

    const validAfter = Math.floor(Date.now() / 1000) + 5
    await Promise.all([
      a.viem.sendTransactionSync({ ...transaction, validAfter }),
      a.viem.sendTransactionSync({ ...transaction, validAfter }),
    ])
    await a.viem.sendTransactionSync(transaction)

    expect(nonceKeys).toMatchInlineSnapshot(`
      [
        "a:protocol",
        "a:0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "a:0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "a:protocol",
      ]
    `)
  })

  test('keeps the protocol nonce of a transfer with an explicit nonce key of 0, also beside another transfer in flight or with `shared`', async () => {
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const nonceKeys: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({ store: Store.memory() }),
        viem({
          transport: custom(
            {
              // oxlint-disable-next-line typescript/require-await
              async request(args: { method: string; params?: unknown }) {
                if (args.method === 'eth_fillTransaction')
                  nonceKeys.push(
                    (args.params as readonly [{ nonceKey?: string }])[0]
                      .nonceKey ?? 'protocol',
                  )
                // The refusal ends each transaction, so no fill waits for an earlier one to land.
                throw Object.assign(new Error('execution reverted'), {
                  code: 3,
                })
              },
            },
            { retryCount: 0 },
          ),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    // The client of a fixed session is \`shared\`, so its other transfers take an expiring nonce.
    const client = accounts.viem({ session })

    await client.sendTransaction(transaction).catch(() => undefined)
    await client
      .sendTransaction({ ...transaction, nonceKey: 0n })
      .catch(() => undefined)

    expect(nonceKeys).toMatchInlineSnapshot(`
      [
        "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "0x0",
      ]
    `)
  })

  test('claims the protocol nonce of each chain apart, so a transfer of another chain waits for no claim of another instance on the origin', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const nonceKeys: string[] = []
    let land = () => {}
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })
    const b = sharedInstance({ log, name: 'b', nonceKeys, owner, path })
    await b.dialog.signIn()
    await b.viem.sendTransactionSync(transaction)
    const c = sharedInstance({
      chain: 4217,
      log,
      name: 'c',
      nonceKeys,
      owner,
      path: Path.join(directory, 'other.json'),
    })
    await c.dialog.signIn()
    await c.viem.sendTransactionSync(transaction)
    const a = sharedInstance({ landed, log, name: 'a', nonceKeys, owner, path })
    await a.session.get()

    const first = a.viem.sendTransactionSync(transaction)
    await expect.poll(() => log.includes('a:send')).toBe(true)
    await c.viem.sendTransactionSync(transaction)
    land()
    await first

    expect(nonceKeys).toMatchInlineSnapshot(`
      [
        "b:protocol",
        "c:protocol",
        "a:protocol",
        "c:protocol",
      ]
    `)
  })

  test('claims no protocol nonce for a transfer with a fee payer, so another instance on the origin keeps the protocol nonce', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const nonceKeys: string[] = []
    let land = () => {}
    const landed = new Promise<void>((resolve) => {
      land = resolve
    })
    const b = sharedInstance({ log, name: 'b', nonceKeys, owner, path })
    await b.dialog.signIn()
    await b.viem.sendTransactionSync(transaction)
    const a = sharedInstance({ landed, log, name: 'a', nonceKeys, owner, path })
    await a.session.get()

    const first = a.viem.sendTransactionSync({
      ...transaction,
      feePayer: privateKeyToAccount(Secp256k1.randomPrivateKey()),
    })
    await expect.poll(() => log.includes('a:send')).toBe(true)
    await b.viem.sendTransactionSync(transaction)
    land()
    await first

    expect(nonceKeys).toMatchInlineSnapshot(`
      [
        "b:protocol",
        "a:0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "b:protocol",
      ]
    `)
  })

  test('ends the claim of the protocol nonce at a transfer that the node reverts, such as one above the spending limit, so a transfer of another instance on the origin starts at once', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() =>
      Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
    )
    const path = Path.join(directory, 'store.json')
    const owner = Secp256k1.randomPrivateKey()
    const log: string[] = []
    const nonceKeys: string[] = []
    const b = sharedInstance({ log, name: 'b', nonceKeys, owner, path })
    await b.dialog.signIn()
    // The chain registers the access key, so no later transaction waits for its registration.
    await b.viem.sendTransactionSync(transaction)
    // The node reverts only the second fill. The first transfer makes the access key known as
    // registered to the instance, so no later fill waits for a registration.
    const reverts = [false, true]
    const a = sharedInstance({
      log,
      name: 'a',
      nonceKeys,
      owner,
      path,
      reverts: () => reverts.shift() ?? false,
    })
    await a.session.get()
    await a.viem.sendTransactionSync(transaction)

    const error = await a.viem
      .sendTransactionSync(transaction)
      .catch((error: BaseError) => error)
    const startedAt = performance.now()
    await b.viem.sendTransactionSync(transaction)
    const waited = performance.now() - startedAt
    await a.viem.sendTransactionSync(transaction)

    expect(String(error)).toContain('SpendingLimitExceeded')
    // The claim of a transaction without a signature ends after 5 seconds.
    expect(waited).toBeLessThan(2_500)
    // The refused transfer is in flight no more, so the next one of its instance keeps the order.
    expect(nonceKeys).toMatchInlineSnapshot(`
      [
        "b:protocol",
        "a:protocol",
        "a:protocol",
        "b:protocol",
        "a:protocol",
      ]
    `)
  })

  test('attaches no key authorization after a reverted transaction that registered the access key, for a synchronous and an asynchronous send', async () => {
    const logs: Record<string, string[]> = {}
    for (const method of ['sendTransaction', 'sendTransactionSync'] as const) {
      const log: string[] = []
      const session = Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        accessKey: createAccessKey({
          chainId: 4217,
          owner: Secp256k1.randomPrivateKey(),
        }),
        user: { email: 'user@example.com', id: 'user_1' },
      })
      const respond = (args: { method: string; params?: unknown }) => {
        const [first] = (args.params ?? []) as readonly unknown[]
        if (args.method === 'eth_chainId') return '0x1079'
        if (args.method === 'eth_fillTransaction') {
          const request = first as Record<string, unknown>
          log.push(
            `fill:${request.keyAuthorization ? 'authorization' : 'none'}`,
          )
          return {
            raw: '0x',
            tx: {
              ...request,
              chainId: '0x1079',
              gas: '0x186a0',
              maxFeePerGas: '0x3b9aca00',
              maxPriorityFeePerGas: '0x1',
              nonce: request.nonce ?? '0x7',
              nonceKey: request.nonceKey ?? '0x0',
              type: '0x76',
            },
          }
        }
        log.push(args.method)
        if (args.method === 'eth_sendRawTransaction')
          return `0x${'11'.repeat(32)}`
        // The chain registers the access key, then reverts the calls.
        return {
          blockHash: `0x${'22'.repeat(32)}`,
          blockNumber: '0x1',
          contractAddress: null,
          cumulativeGasUsed: '0x5208',
          effectiveGasPrice: '0x1',
          from: '0x0000000000000000000000000000000000000002',
          gasUsed: '0x5208',
          logs: [],
          logsBloom: `0x${'00'.repeat(256)}`,
          status: '0x0',
          to: '0x00000000000000000000000000000000000000aa',
          transactionHash: `0x${'11'.repeat(32)}`,
          transactionIndex: '0x0',
          type: '0x76',
        }
      }
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [
          viem({
            transport: custom(
              {
                request: (args) => Promise.resolve().then(() => respond(args)),
              },
              { retryCount: 0 },
            ),
          }),
        ],
        url: 'http://127.0.0.1:9',
      })
      const client = accounts.viem({ session })

      if (method === 'sendTransaction') {
        const hash = await client.sendTransaction(transaction)
        await client.getTransactionReceipt({ hash })
      } else
        await client.sendTransactionSync({
          ...transaction,
          throwOnReceiptRevert: false,
        })
      await client.sendTransaction(transaction)
      logs[method] = log
    }

    expect(logs).toMatchInlineSnapshot(`
      {
        "sendTransaction": [
          "fill:authorization",
          "eth_sendRawTransaction",
          "eth_getTransactionReceipt",
          "fill:none",
          "eth_sendRawTransaction",
        ],
        "sendTransactionSync": [
          "fill:authorization",
          "eth_sendRawTransactionSync",
          "fill:none",
          "eth_sendRawTransaction",
        ],
      }
    `)
  })

  test('fills the next transaction once the asynchronous send that registers the access key lands, when the app reads its receipt with another client', async () => {
    const hash = `0x${'11'.repeat(32)}`
    const log: string[] = []
    // The node returns no receipt for the first read, as before the block of the transaction.
    let reads = 0
    const respond = (args: { method: string; params?: unknown }) => {
      const [first] = (args.params ?? []) as readonly unknown[]
      if (args.method === 'eth_chainId') return '0x1079'
      if (args.method === 'eth_sendRawTransaction') {
        log.push('send')
        return hash
      }
      if (args.method === 'eth_getTransactionReceipt') {
        reads += 1
        log.push(reads === 1 ? 'pending' : 'receipt')
        return reads === 1 ? null : { status: '0x1', transactionHash: first }
      }
      const request = first as Record<string, unknown>
      log.push(`fill:${request.keyAuthorization ? 'authorization' : 'none'}`)
      return {
        raw: '0x',
        tx: {
          ...request,
          chainId: '0x1079',
          gas: '0x186a0',
          maxFeePerGas: '0x3b9aca00',
          maxPriorityFeePerGas: '0x1',
          nonce: request.nonce ?? '0x7',
          nonceKey: request.nonceKey ?? '0x0',
          type: '0x76',
        },
      }
    }
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          transport: custom({
            request: (args) => Promise.resolve().then(() => respond(args)),
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const client = accounts.viem({
      session: Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })

    await client.sendTransaction(transaction)
    // Both wait for the first one, and share the reads of its receipt.
    await Promise.all([
      client.sendTransaction(transaction),
      client.sendTransaction(transaction),
    ])

    expect(log).toMatchInlineSnapshot(`
      [
        "fill:authorization",
        "send",
        "pending",
        "receipt",
        "fill:none",
        "fill:none",
        "send",
        "send",
      ]
    `)
  }, 15_000)

  test('reads the receipt of the asynchronous send that registers the access key again after a read that throws synchronously', async () => {
    const hash = `0x${'11'.repeat(32)}`
    const log: string[] = []
    let reads = 0
    const respond = (args: { method: string; params?: unknown }) => {
      const [first] = (args.params ?? []) as readonly unknown[]
      if (args.method === 'eth_chainId') return '0x1079'
      if (args.method === 'eth_sendRawTransaction') {
        log.push('send')
        return hash
      }
      const request = first as Record<string, unknown>
      log.push(`fill:${request.keyAuthorization ? 'authorization' : 'none'}`)
      return {
        raw: '0x',
        tx: {
          ...request,
          chainId: '0x1079',
          gas: '0x186a0',
          maxFeePerGas: '0x3b9aca00',
          maxPriorityFeePerGas: '0x1',
          nonce: request.nonce ?? '0x7',
          nonceKey: request.nonceKey ?? '0x0',
          type: '0x76',
        },
      }
    }
    // No helper of Viem wraps this request in a promise, so its first read of a receipt throws
    // before it returns one.
    const request = (args: { method: string; params?: unknown }) => {
      if (args.method === 'eth_getTransactionReceipt') {
        reads += 1
        log.push(reads === 1 ? 'throw' : 'receipt')
        if (reads === 1) throw new Error('The transport is not ready.')
        const [first] = (args.params ?? []) as readonly unknown[]
        return Promise.resolve({ status: '0x1', transactionHash: first })
      }
      return Promise.resolve().then(() => respond(args))
    }
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          transport: () => ({
            config: {
              key: 'raw',
              name: 'Raw',
              request: request as never,
              retryCount: 0,
              type: 'raw',
            },
            request: request as never,
            value: undefined,
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const client = accounts.viem({
      session: Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })

    await client.sendTransaction(transaction)
    await client.sendTransaction(transaction)

    expect(log).toMatchInlineSnapshot(`
      [
        "fill:authorization",
        "send",
        "throw",
        "receipt",
        "fill:none",
        "send",
      ]
    `)
  }, 15_000)

  test('reads the receipt of each asynchronous send that registers the access key again while the read of another one never settles', async () => {
    const hashes = [`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`]
    const log: string[] = []
    let sends = 0
    let reads = 0
    // The read of the first send's receipt never settles. The second send lands at its second read.
    const respond = (args: { method: string; params?: unknown }) => {
      const [first] = (args.params ?? []) as readonly unknown[]
      if (args.method === 'eth_chainId') return '0x1079'
      if (args.method === 'eth_sendRawTransaction') {
        log.push('send')
        return hashes[sends++]
      }
      if (args.method === 'eth_getTransactionReceipt') {
        if (first === hashes[0]) {
          log.push('stall')
          return new Promise(() => {})
        }
        reads += 1
        log.push(reads === 1 ? 'pending' : 'receipt')
        return reads === 1 ? null : { status: '0x1', transactionHash: first }
      }
      const request = first as Record<string, unknown>
      log.push(`fill:${request.keyAuthorization ? 'authorization' : 'none'}`)
      return {
        raw: '0x',
        tx: {
          ...request,
          chainId: '0x1079',
          gas: '0x186a0',
          maxFeePerGas: '0x3b9aca00',
          maxPriorityFeePerGas: '0x1',
          nonce: request.nonce ?? '0x7',
          nonceKey: request.nonceKey ?? '0x0',
          type: '0x76',
        },
      }
    }
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          transport: custom({
            request: (args) => Promise.resolve().then(() => respond(args)),
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const client = accounts.viem({
      session: Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })

    await client.sendTransaction(transaction)
    // The second one waits until the hold of the first one expires, then sends the authorization.
    await client.sendTransaction(transaction)
    await client.sendTransaction(transaction)

    expect(log).toMatchInlineSnapshot(`
      [
        "fill:authorization",
        "send",
        "stall",
        "fill:authorization",
        "send",
        "pending",
        "receipt",
        "fill:none",
        "send",
      ]
    `)
  }, 15_000)

  test('ends the reads of the receipt of an asynchronous send once no fill waits for its registration', async () => {
    const hashes = [`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`]
    const log: string[] = []
    // The node returns no receipt, as for a transaction that never reaches a block.
    const respond = (args: { method: string; params?: unknown }) => {
      const [first] = (args.params ?? []) as readonly unknown[]
      if (args.method === 'eth_chainId') return '0x1079'
      if (args.method === 'eth_sendRawTransaction') {
        log.push('send')
        return hashes[log.filter((entry) => entry === 'send').length - 1]
      }
      if (args.method === 'eth_getTransactionReceipt') {
        log.push('pending')
        return null
      }
      const request = first as Record<string, unknown>
      log.push(`fill:${request.keyAuthorization ? 'authorization' : 'none'}`)
      return {
        raw: '0x',
        tx: {
          ...request,
          chainId: '0x1079',
          gas: '0x186a0',
          maxFeePerGas: '0x3b9aca00',
          maxPriorityFeePerGas: '0x1',
          nonce: request.nonce ?? '0x7',
          nonceKey: request.nonceKey ?? '0x0',
          type: '0x76',
        },
      }
    }
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          transport: custom({
            request: (args) => Promise.resolve().then(() => respond(args)),
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const client = accounts.viem({
      session: Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    })

    await client.sendTransaction(transaction)
    // The second one waits until the hold of the first one expires, then holds the registration.
    await client.sendTransaction(transaction)
    const reads = log.filter((entry) => entry === 'pending').length
    // Three polling intervals, in which no fill waits for the hold of the second one.
    await new Promise((resolve) => setTimeout(resolve, 1_500))

    expect(reads).toBeGreaterThan(0)
    expect(log.filter((entry) => entry === 'pending').length).toBe(reads)
  }, 15_000)

  test('sends the first transaction of an access key once the store ends the lock of its registration that a stopped process left', async () => {
    const { accounts, abandon } = await stalled()
    await abandon()

    // The tests of `Store.file` show when a lock goes stale, and the machine tests of
    // `machines.hold` that the fill starts only once it holds the lock.
    await accounts.viem.sendTransactionSync(transaction)

    expect(log(accounts)).toMatchInlineSnapshot(`
      [
        "a:lock",
        "a:locked",
        "a:fill:authorization",
        "a:send",
        "a:receipt",
      ]
    `)
  }, 30_000)

  test('rejects a retry with RetryAccountError, and starts no device grant, when the session changes to another user before the fix reads it', async () => {
    const store = Store.memory()
    const token = '0x20c0000000000000000000000000000000000001'
    // Whether the node refuses each fill for the balance of the token.
    let refuse = false
    // What the node runs while it holds the next balance read.
    let during: (() => Promise<void>) | undefined
    const transport = custom({
      async request(args: { method: string; params?: unknown }) {
        const [first] = (args.params ?? []) as readonly unknown[]
        if (args.method === 'eth_chainId') return '0xa5bf'
        if (args.method === 'eth_fillTransaction') {
          const request = first as Record<string, unknown>
          if (refuse)
            throw Object.assign(new Error('execution reverted'), {
              code: 3,
              data: encodeErrorResult({
                abi: Abis.tip20,
                args: [0n, 1_000_000n, token],
                errorName: 'InsufficientBalance',
              }),
            })
          return {
            raw: '0x',
            tx: {
              ...request,
              chainId: '0xa5bf',
              gas: '0x186a0',
              maxFeePerGas: '0x3b9aca00',
              maxPriorityFeePerGas: '0x1',
              nonce: request.nonce ?? '0x7',
              nonceKey: request.nonceKey ?? '0x0',
              type: '0x76',
            },
          }
        }
        if (args.method === 'eth_call') {
          const hook = during
          during = undefined
          await hook?.()
          return `0x${'00'.repeat(32)}`
        }
        // The receipt of the first transaction, which registers the access key.
        if (args.method === 'eth_sendRawTransactionSync')
          return {
            blockHash: `0x${'22'.repeat(32)}`,
            blockNumber: '0x1',
            contractAddress: null,
            cumulativeGasUsed: '0x5208',
            effectiveGasPrice: '0x1',
            from: '0x0000000000000000000000000000000000000001',
            gasUsed: '0x5208',
            logs: [],
            logsBloom: `0x${'00'.repeat(256)}`,
            status: '0x1',
            to: '0x00000000000000000000000000000000000000aa',
            transactionHash: `0x${'11'.repeat(32)}`,
            transactionIndex: '0x0',
            type: '0x76',
          }
        throw new Error(`Unexpected request: ${args.method}`)
      },
    })
    const codes: unknown[] = []
    const create = (user: string) =>
      Accounts.create({
        chain: 42431,
        clientId: 'cli:acme-example',
        plugins: [
          device({ onCode: (code) => void codes.push(code) }),
          dialog({ user: { email: `${user}@example.com`, id: user } }),
          viem({ transport }),
        ],
        store,
        // No Tempo ID listens at the URL, so a code request of the retry's device grant fails.
        url: 'http://127.0.0.1:9',
      })
    const accounts = create('user_1')
    const other = create('user_2')
    await accounts.dialog.signIn()
    await accounts.viem.sendTransactionSync({
      calls: [{ data: '0x', to: '0x00000000000000000000000000000000000000aa' }],
      feeToken: token,
    })
    refuse = true
    // Another instance on the same store signs in another user, whose session this instance adopts
    // while the retry reads the balance of the token.
    during = async () => {
      const session = await other.dialog.signIn()
      await expect
        .poll(() => accounts.viem.account.address)
        .toBe(session.accessKey!.account)
    }

    const error = await accounts.viem.token
      .transferSync({
        amount: 1_000_000n,
        feeToken: token,
        to: '0x00000000000000000000000000000000000000b0',
        token,
      })
      .catch((error: unknown) => error)

    expect({ codes, error }).toMatchInlineSnapshot(`
      {
        "codes": [],
        "error": [Plugins.viem.RetryAccountError: The sign-in for a new access key returned another account. The transaction did not send. Sign in with the same account, then send it again.],
      }
    `)
  })

  test('rejects an unsigned failure of a live access key with its own error while the sign-in of another call waits for its approval', async () => {
    const tempoId = Http.createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        const code = request.url === '/device/code'
        response.writeHead(code ? 200 : 400, {
          'Content-Type': 'application/json',
        })
        response.end(
          JSON.stringify(
            code
              ? {
                  device_code: 'device-code',
                  expires_in: 600,
                  interval: 1,
                  user_code: 'ABCD-EFGH',
                  verification_uri: `${url}/device`,
                }
              : { error: 'authorization_pending' },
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
    const url = `http://127.0.0.1:${(tempoId.address() as { port: number }).port}`
    const clientId = 'cli:acme-example'
    const state = Session.from({
      accessKey: createAccessKey({
        chainId: 42431,
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: 'refresh-token',
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:${JSON.stringify([url, clientId, 42431])}`,
      { state: { session: state }, version: 0 },
    )
    const codes: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId,
      plugins: [
        device({ onCode: (code) => void codes.push(code.userCode) }),
        viem({ transport: http('http://127.0.0.1:9') }),
      ],
      store,
      url,
    })
    await accounts.session.get()
    const { retry } = accounts.viem[
      ViemSettings.settings as never
    ] as unknown as viem.Settings
    const fix = (options: {
      error: Error
      signal?: AbortSignal | undefined
      unsigned?: true | undefined
    }) =>
      retry
        .fix(
          { kind: 'accessKey', unsigned: options.unsigned },
          {
            address: state.accessKey!.account,
            chainId: 42431,
            error: options.error,
            signal: options.signal,
            state,
          },
        )
        .catch((error: unknown) => error)
    const controller = new AbortController()
    const signing = fix({
      error: new Error('The node refused the access key.'),
      signal: controller.signal,
    })
    await expect.poll(() => codes, { timeout: 5_000 }).toEqual(['ABCD-EFGH'])

    const unsigned = await fix({
      error: new Accounts.AccessKeyRequiredError(),
      unsigned: true,
    })
    controller.abort(new Error('The user left.'))

    expect((unsigned as Error).name).toMatchInlineSnapshot(
      `"Accounts.AccessKeyRequiredError"`,
    )
    expect(await signing).toMatchInlineSnapshot(`[Error: The user left.]`)
  })

  test('rejects a retry with SignedOutError at a sign-out while its device grant waits for the approval, before the revocation has an answer, also beside a plugin whose hook rejects, for a client that another plugin builds, and while a sign-out with `everywhere` waits for the first', async () => {
    const token = '0x20c0000000000000000000000000000000000001' as const
    const revocations: Http.ServerResponse[] = []
    const tempoId = Http.createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        if (request.url === '/device/code') {
          response.writeHead(200, { 'Content-Type': 'application/json' })
          response.end(
            JSON.stringify({
              device_code: 'device-code',
              expires_in: 600,
              interval: 1,
              user_code: 'ABCD-EFGH',
              verification_uri: `${url}/device`,
            }),
          )
          return
        }
        if (request.url === '/oauth2/token') {
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: 'authorization_pending' }))
          return
        }
        if (request.url === '/oauth2/revoke') {
          revocations.push(response)
          // Only the first revocation stays without an answer. A later sign-out sends it again.
          if (revocations.length > 1) response.destroy()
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
    const url = `http://127.0.0.1:${(tempoId.address() as { port: number }).port}`
    // The node refuses each transaction for the access key's spent limit.
    const transport = custom({
      request(args: { method: string }) {
        if (args.method === 'eth_chainId') return Promise.resolve('0xa5bf')
        return Promise.reject(
          Object.assign(
            new Error(
              'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
            ),
            { code: 3, data: '0x8a9e71ea' },
          ),
        )
      },
    })

    /** Signs out of an instance with `plugins` while its transfer waits for the approval. */
    async function interrupt(
      plugins: readonly Plugin.Option[],
      options: { clientId?: string; everywhere?: boolean } = {},
    ) {
      const { clientId = 'cli:acme-example', everywhere = false } = options
      const store = Store.memory()
      await store.setItem(
        `tempo-id:session:${JSON.stringify([url, clientId, 42431])}`,
        {
          state: {
            session: Session.from({
              accessKey: createAccessKey({
                chainId: 42431,
                limits: [{ limit: 10_000_000n, token }],
                owner: Secp256k1.randomPrivateKey(),
              }),
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              refreshToken: 'refresh-token',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )
      const codes: string[] = []
      const accounts = Accounts.create({
        chain: 42431,
        clientId,
        plugins: [
          device({ onCode: (code) => void codes.push(code.userCode) }),
          ...plugins,
        ],
        store,
        url,
      })
      await accounts.session.get()

      const sent = (accounts as unknown as { viem: viem.Namespace }).viem
        .sendTransactionSync({
          ...Actions.token.transfer.call({
            amount: 20_000_000n,
            to: '0x00000000000000000000000000000000000000b0',
            token,
          }),
          feeToken: token,
        })
        .catch((reason: unknown) => reason)
      await expect.poll(() => codes, { timeout: 5_000 }).toEqual(['ABCD-EFGH'])
      revocations.length = 0
      const signedOut = accounts.signOut().catch((reason: unknown) => reason)
      const later = everywhere
        ? accounts.signOut({ everywhere }).catch((reason: unknown) => reason)
        : undefined
      const transaction = await sent
      await expect.poll(() => revocations.length).toBe(1)
      revocations[0]!.destroy()
      await later

      return { signOut: await signedOut, transaction }
    }

    expect({
      default: await interrupt([viem({ transport })]),
      nested: await interrupt([
        Plugin.from({
          extend(instance: Accounts.Accounts, context: Plugin.Context) {
            const client = viem({ transport }).actions!(
              context,
            ) as viem.Namespace & {
              [ViemSettings.attach]: (instance: Accounts.Accounts) => void
            }
            client[ViemSettings.attach](instance)
            return { viem: client }
          },
          id: 'nested',
        }),
      ]),
      rejecting: await interrupt([
        Plugin.from({
          hooks: {
            beforeSignOut: () => Promise.reject(new Error('hook refused')),
          },
          id: 'rejecting',
        }),
        viem({ transport }),
      ]),
      waiting: await interrupt([viem({ transport })], {
        clientId: 'example',
        everywhere: true,
      }),
    }).toMatchInlineSnapshot(`
      {
        "default": {
          "signOut": [Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.],
          "transaction": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        },
        "nested": {
          "signOut": [Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.],
          "transaction": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        },
        "rejecting": {
          "signOut": [Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.],
          "transaction": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        },
        "waiting": {
          "signOut": [Accounts.RequestError: The revocation received no response. Check the connection, and sign out again.],
          "transaction": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        },
      }
    `)
  }, 20_000)

  test('starts the device funding retry with the reverted required balance when the RPC balance read fails', async () => {
    const token = '0x20c0000000000000000000000000000000000001' as const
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
    const url = `http://127.0.0.1:${(tempoId.address() as { port: number }).port}`
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 42431])}`,
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 42431,
              limits: [{ limit: 10_000_000n, token }],
              owner,
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [
        device({ onCode: () => {} }),
        viem({
          transport: custom({
            request(args: { method: string }) {
              if (args.method === 'eth_chainId')
                return Promise.resolve('0xa5bf')
              if (args.method === 'eth_fillTransaction')
                return Promise.reject(
                  Object.assign(new Error('execution reverted'), {
                    code: 3,
                    data: encodeErrorResult({
                      abi: Abis.tip20,
                      args: [0n, 1_000_000n, token],
                      errorName: 'InsufficientBalance',
                    }),
                  }),
                )
              if (args.method === 'eth_call')
                return Promise.reject(new Error('rpc unavailable'))
              return Promise.reject(
                new Error(`Unexpected request: ${args.method}`),
              )
            },
          }),
        }),
      ],
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.viem.token
      .transferSync({
        amount: 1_000_000n,
        feeToken: token,
        to: '0x00000000000000000000000000000000000000b0',
        token,
      })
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
        "fundingHint": "1.1",
        "fundingToken": "0x20C0000000000000000000000000000000000001",
        "name": "Accounts.RequestError",
        "reason": "funding_not_allowed",
        "requests": 1,
      }
    `)
  })

  test('skips the device funding retry for a batch call when the RPC balance read fails', async () => {
    const token = '0x20c0000000000000000000000000000000000001' as const
    let deviceRequests = 0
    const tempoId = Http.createServer((request, response) => {
      if (request.url === '/device/code') deviceRequests++
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url =
      'http://127.0.0.1:' + (tempoId.address() as { port: number }).port
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      'tempo-id:session:' + JSON.stringify([url, 'cli:acme-example', 42431]),
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 42431,
              limits: [{ limit: 10_000_000n, token }],
              owner,
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [
        device({ onCode: () => {} }),
        viem({
          transport: custom({
            request(args: { method: string }) {
              if (args.method === 'eth_chainId')
                return Promise.resolve('0xa5bf')
              if (args.method === 'eth_fillTransaction')
                return Promise.reject(
                  Object.assign(new Error('execution reverted'), {
                    code: 3,
                    data: encodeErrorResult({
                      abi: Abis.tip20,
                      args: [1_000_000n, 3_000_000n, token],
                      errorName: 'InsufficientBalance',
                    }),
                  }),
                )
              if (args.method === 'eth_call')
                return Promise.reject(new Error('rpc unavailable'))
              return Promise.reject(
                new Error('Unexpected request: ' + args.method),
              )
            },
          }),
        }),
      ],
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.viem
      .sendTransactionSync({
        calls: [
          { data: '0x', to: '0x00000000000000000000000000000000000000b0' },
          { data: '0x', to: '0x00000000000000000000000000000000000000b1' },
        ],
        feeToken: token,
      })
      .catch((error: unknown) => error)

    expect({
      name: error instanceof Error ? error.name : undefined,
      requests: deviceRequests,
    }).toMatchInlineSnapshot(`
      {
        "name": "ContractFunctionExecutionError",
        "requests": 0,
      }
    `)
  })

  test('sends a transfer above the limit with the access key that another process on a `Store.file` signed in for, and rejects it with SignedOutError once that process signed out, with no device grant', async () => {
    const chainId = 42431
    const token = Tokens.ousd(chainId).address
    const owner = Secp256k1.randomPrivateKey()
    const sessionOf = (limit: bigint, expiresIn: number) =>
      Session.from({
        accessKey: createAccessKey({
          chainId,
          limits: [{ limit, token }],
          owner,
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + expiresIn,
        user: { email: 'user@example.com', id: 'user_1' },
      })
    const results: Record<string, unknown> = {}

    for (const change of ['signIn', 'signOut'] as const) {
      const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
      onTestFinished(() =>
        Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
      )
      const path = Path.join(directory, 'store.json')
      // The instances of one process hear each other through `connect`, and two processes do not.
      const { connect: _, ...store } = File.create(path)
      let requests = 0
      let sent = 0
      const codes = Http.createServer((_request, response) => {
        requests++
        response.writeHead(404).end()
      })
      await new Promise<void>((resolve) =>
        codes.listen(0, '127.0.0.1', resolve),
      )
      onTestFinished(
        () => new Promise<void>((resolve) => codes.close(() => resolve())),
      )
      const url = `http://127.0.0.1:${(codes.address() as { port: number }).port}`
      const name = `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', chainId])}`
      const first = sessionOf(5_000_000n, 3_600_000)
      const second = sessionOf(50_000_000n, 3_601_000)
      const save = (session: Session.Any | undefined) =>
        File.create(path).setItem(name, { state: { session }, version: 0 })
      const keyId = first.accessKey!.keyAuthorization.keyId.toLowerCase()
      const fills: ('first' | 'second')[] = []
      const accounts = Accounts.create({
        chain: chainId,
        clientId: 'cli:acme-example',
        plugins: [
          device({ onCode: () => {} }),
          viem({
            transport: custom(
              {
                request(args: { method: string; params?: unknown }) {
                  if (args.method === 'eth_chainId')
                    return Promise.resolve('0xa5bf')
                  if (args.method === 'eth_fillTransaction') {
                    const own = JSON.stringify(args.params)
                      .toLowerCase()
                      .includes(keyId)
                    fills.push(own ? 'first' : 'second')
                    // The limit of the first access key is below the transfer.
                    if (own)
                      return Promise.reject(
                        Object.assign(
                          new Error(
                            'execution reverted: SpendingLimitExceeded',
                          ),
                          { code: 3, data: '0x8a9e71ea' },
                        ),
                      )
                  }
                  if (args.method === 'eth_fillTransaction') {
                    const [request] = args.params as [Record<string, unknown>]
                    return Promise.resolve({
                      raw: '0x',
                      tx: {
                        ...request,
                        chainId: '0xa5bf',
                        gas: '0x186a0',
                        maxFeePerGas: '0x3b9aca00',
                        maxPriorityFeePerGas: '0x1',
                        nonce: '0x7',
                        nonceKey: '0x0',
                        type: '0x76',
                      },
                    })
                  }
                  if (args.method === 'eth_sendRawTransactionSync') {
                    const [serialized] = args.params as [
                      TxEnvelopeTempo.Serialized,
                    ]
                    const { signature } =
                      TxEnvelopeTempo.deserialize(serialized)
                    if (signature) sent++
                    return Promise.resolve({
                      blockHash: `0x${'22'.repeat(32)}`,
                      blockNumber: '0x1',
                      contractAddress: null,
                      cumulativeGasUsed: '0x5208',
                      effectiveGasPrice: '0x1',
                      from: first.accessKey!.account,
                      gasUsed: '0x5208',
                      logs: [],
                      logsBloom: `0x${'00'.repeat(256)}`,
                      status: '0x1',
                      to: token,
                      transactionHash: `0x${'11'.repeat(32)}`,
                      transactionIndex: '0x0',
                      type: '0x76',
                    })
                  }
                  return Promise.reject(
                    new Error('The node answers no other request.'),
                  )
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store: Store.from(store),
        url,
      })
      await save(first)
      await accounts.session.get()

      await save(change === 'signIn' ? second : undefined)
      const error = await accounts.viem
        .sendTransactionSync({
          calls: [
            Actions.token.transfer.call({
              amount: 6_000_000n,
              to: '0x00000000000000000000000000000000000000b0',
              token,
            }),
          ],
        })
        .catch((error: unknown) => error)
      results[change] = {
        codeRequests: requests,
        fills: [...new Set(fills)],
        sent,
        signedOut: error instanceof Accounts.SignedOutError,
      }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "signIn": {
          "codeRequests": 0,
          "fills": [
            "first",
            "second",
          ],
          "sent": 1,
          "signedOut": false,
        },
        "signOut": {
          "codeRequests": 0,
          "fills": [
            "first",
          ],
          "sent": 0,
          "signedOut": true,
        },
      }
    `)
  })

  test("rejects the node's bare refusal of a spent limit with no device grant for a fee token outside the access key's limits, and signs in for a refusal with revert data", async () => {
    const ousd = Tokens.ousd(42431).address
    const path = '0x20c0000000000000000000000000000000000000' as const
    let deviceRequests = 0
    const tempoId = Http.createServer((request, response) => {
      if (request.url === '/device/code') deviceRequests++
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url =
      'http://127.0.0.1:' + (tempoId.address() as { port: number }).port
    // The node's transaction pool refuses the fee in a token without a limit with the bare error
    // name and no revert data. A refusal with revert data names a spent limit, which a sponsor relay
    // as the plugin's `transport` can send for a fee token outside the limits.
    const refusals = {
      bare: () =>
        Object.assign(new Error('SpendingLimitExceeded'), { code: -32000 }),
      reverted: () =>
        Object.assign(
          new Error(
            'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
          ),
          { code: 3, data: '0x8a9e71ea' },
        ),
    }
    const results: Record<string, unknown> = {}

    for (const [name, refusal] of Object.entries(refusals)) {
      deviceRequests = 0
      const store = Store.memory()
      const owner = Secp256k1.randomPrivateKey()
      await store.setItem(
        'tempo-id:session:' + JSON.stringify([url, 'cli:acme-example', 42431]),
        {
          state: {
            session: Session.from({
              accessKey: createAccessKey({
                chainId: 42431,
                limits: [{ limit: 5_000_000n, token: ousd }],
                owner,
              }),
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'cli:acme-example',
        plugins: [
          device({ onCode: () => {} }),
          viem({
            transport: custom(
              {
                async request(args: { method: string; params?: unknown }) {
                  const [first] = (args.params ?? []) as readonly unknown[]
                  if (args.method === 'eth_chainId') return '0xa5bf'
                  if (args.method === 'eth_fillTransaction') {
                    const request = first as Record<string, unknown>
                    return {
                      raw: '0x',
                      tx: {
                        ...request,
                        chainId: '0xa5bf',
                        gas: '0x186a0',
                        maxFeePerGas: '0x3b9aca00',
                        maxPriorityFeePerGas: '0x1',
                        nonce: request.nonce ?? '0x7',
                        nonceKey: request.nonceKey ?? '0x0',
                        type: '0x76',
                      },
                    }
                  }
                  if (args.method === 'eth_sendRawTransactionSync')
                    return Promise.reject(refusal())
                  // The read of the spent limit fails, which counts as a spent limit.
                  if (args.method === 'eth_call')
                    return Promise.reject(new Error('rpc unavailable'))
                  return Promise.reject(
                    new Error('Unexpected request: ' + args.method),
                  )
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store,
        url,
      })
      await accounts.session.get()

      const error = await accounts.viem
        .sendTransactionSync({
          data: '0x12345678',
          feeToken: path,
          to: '0x00000000000000000000000000000000000000b0',
        })
        .catch((error: unknown) => error)
      results[name] = {
        name: (error as Error | undefined)?.name,
        requests: deviceRequests,
      }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "bare": {
          "name": "TransactionExecutionError",
          "requests": 0,
        },
        "reverted": {
          "name": "Accounts.RequestError",
          "requests": 1,
        },
      }
    `)
  })

  test("rejects the node's bare refusal of a spent limit with no device grant while the limit of the fee token is unspent, also with another limit spent", async () => {
    const ousd = Tokens.ousd(42431).address
    const path = '0x20c0000000000000000000000000000000000000' as const
    let deviceRequests = 0
    const tempoId = Http.createServer((request, response) => {
      if (request.url === '/device/code') deviceRequests++
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url =
      'http://127.0.0.1:' + (tempoId.address() as { port: number }).port
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    // The access key spent part of its limit of `ousd`, and none of its limit of the fee token.
    const remaining: Record<string, bigint> = {
      [ousd.toLowerCase()]: 1_000_000n,
      [path]: 1_000_000n,
    }
    await store.setItem(
      'tempo-id:session:' + JSON.stringify([url, 'cli:acme-example', 42431]),
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 42431,
              limits: [
                { limit: 5_000_000n, token: ousd },
                { limit: 1_000_000n, token: path },
              ],
              owner,
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [
        device({ onCode: () => {} }),
        viem({
          transport: custom(
            {
              async request(args: { method: string; params?: unknown }) {
                const [first] = (args.params ?? []) as readonly unknown[]
                if (args.method === 'eth_chainId') return '0xa5bf'
                if (args.method === 'eth_fillTransaction') {
                  const request = first as Record<string, unknown>
                  return {
                    raw: '0x',
                    tx: {
                      ...request,
                      chainId: '0xa5bf',
                      gas: '0x186a0',
                      maxFeePerGas: '0x3b9aca00',
                      maxPriorityFeePerGas: '0x1',
                      nonce: request.nonce ?? '0x7',
                      nonceKey: request.nonceKey ?? '0x0',
                      type: '0x76',
                    },
                  }
                }
                // The node's transaction pool refuses the fee with the bare error name and no revert
                // data.
                if (args.method === 'eth_sendRawTransactionSync')
                  return Promise.reject(
                    Object.assign(new Error('SpendingLimitExceeded'), {
                      code: -32000,
                    }),
                  )
                if (args.method === 'eth_call') {
                  const call = decodeFunctionData({
                    abi: Abis.accountKeychain,
                    data: (first as { data: `0x${string}` }).data,
                  })
                  if (call.functionName === 'getKey')
                    return encodeFunctionResult({
                      abi: Abis.accountKeychain,
                      functionName: 'getKey',
                      result: {
                        enforceLimits: true,
                        expiry: 2n ** 40n,
                        isRevoked: false,
                        keyId: call.args[1],
                        signatureType: 0,
                      },
                    })
                  if (call.functionName === 'getRemainingLimit')
                    return encodeFunctionResult({
                      abi: Abis.accountKeychain,
                      functionName: 'getRemainingLimit',
                      result: remaining[call.args[2].toLowerCase()]!,
                    })
                  if (call.functionName === 'getRemainingLimitWithPeriod')
                    return encodeFunctionResult({
                      abi: Abis.accountKeychain,
                      functionName: 'getRemainingLimitWithPeriod',
                      result: [remaining[call.args[2].toLowerCase()]!, 0n],
                    })
                }
                return Promise.reject(
                  new Error('Unexpected request: ' + args.method),
                )
              },
            },
            { retryCount: 0 },
          ),
        }),
      ],
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.viem
      .sendTransactionSync({
        data: '0x12345678',
        feeToken: path,
        to: '0x00000000000000000000000000000000000000b0',
      })
      .catch((error: unknown) => error)

    expect({
      details: (error as BaseError | undefined)?.details,
      requests: deviceRequests,
    }).toMatchInlineSnapshot(`
      {
        "details": "SpendingLimitExceeded",
        "requests": 0,
      }
    `)
  })

  test('skips the device funding retry for an arbitrary contract call when the RPC balance read fails', async () => {
    const token = '0x20c0000000000000000000000000000000000001' as const
    let deviceRequests = 0
    const tempoId = Http.createServer((request, response) => {
      if (request.url === '/device/code') deviceRequests++
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url =
      'http://127.0.0.1:' + (tempoId.address() as { port: number }).port
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      'tempo-id:session:' + JSON.stringify([url, 'cli:acme-example', 42431]),
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 42431,
              limits: [{ limit: 10_000_000n, token }],
              owner,
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [
        device({ onCode: () => {} }),
        viem({
          transport: custom({
            request(args: { method: string }) {
              if (args.method === 'eth_chainId')
                return Promise.resolve('0xa5bf')
              if (args.method === 'eth_fillTransaction')
                return Promise.reject(
                  Object.assign(new Error('execution reverted'), {
                    code: 3,
                    data: encodeErrorResult({
                      abi: Abis.tip20,
                      args: [1_000_000n, 3_000_000n, token],
                      errorName: 'InsufficientBalance',
                    }),
                  }),
                )
              if (args.method === 'eth_call')
                return Promise.reject(new Error('rpc unavailable'))
              return Promise.reject(
                new Error('Unexpected request: ' + args.method),
              )
            },
          }),
        }),
      ],
      store,
      url,
    })
    await accounts.session.get()

    const error = await accounts.viem
      .sendTransactionSync({
        data: '0x12345678',
        feeToken: token,
        to: '0x00000000000000000000000000000000000000b0',
      })
      .catch((error: unknown) => error)

    expect({
      name: error instanceof Error ? error.name : undefined,
      requests: deviceRequests,
    }).toMatchInlineSnapshot(`
      {
        "name": "ContractFunctionExecutionError",
        "requests": 0,
      }
    `)
  })

  test('pay rejects with the RequestError of the device grant that its retry of a spent limit starts outside a page', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const token = Tokens.ousd(4217).address
    const accessKey = createAccessKey({
      chainId: 4217,
      limits: [{ limit: 10_000_000n, token }],
      owner,
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",4217]',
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
      chain: 4217,
      clientId: 'cli:acme-example',
      plugins: [
        device({ onCode: () => {} }),
        viem({
          // The node refuses each transaction for the access key's spent limit.
          transport: custom({
            request(args) {
              if (args.method === 'eth_chainId')
                return Promise.resolve('0x1079')
              return Promise.reject(
                Object.assign(
                  new Error(
                    'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
                  ),
                  { code: 3, data: '0x8a9e71ea' },
                ),
              )
            },
          }),
        }),
      ],
      store,
      // No Tempo ID listens at the URL, so the code request of the retry's device grant fails.
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts
      .pay({
        amount: '20',
        to: '0x000000000000000000000000000000000000dEaD',
        token: 'ousd',
      })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The code request received no response. Check the connection, and request a new code.]`,
    )
  })

  test('pay shares one transport across concurrent and later payments on the same chain', async () => {
    const transport = http('http://127.0.0.1:9', { retryCount: 0 })
    let starts = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        dialog({ privateKey: Secp256k1.randomPrivateKey() }),
        viem({
          transport(options) {
            starts++
            return transport(options)
          },
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    await accounts.dialog.signIn()
    const pay = () =>
      accounts
        .pay({
          amount: '1',
          to: '0x0000000000000000000000000000000000000001',
          token: 'ousd',
        })
        .catch(() => undefined)

    const before = starts
    await Promise.all([pay(), pay()])
    await pay()

    expect(starts - before).toMatchInlineSnapshot(`1`)
  })

  test('pay starts the device grant of a spent limit outside a page while another payment of the instance lands', async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const requests: string[] = []
    // The server refuses the code request, so its error shows that the grant started.
    const tempoId = Http.createServer((request, response) => {
      requests.push(request.url!)
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url = `http://127.0.0.1:${(tempoId.address() as { port: number }).port}`
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 4217])}`,
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 4217,
              limits: [{ limit: 5_000_000n, token }],
              owner: Secp256k1.randomPrivateKey(),
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const sent: string[] = []
    const node = payTransport({ sent, sponsored: true })({})
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'cli:acme-example',
      plugins: [
        device({ onCode: () => {} }),
        viem({
          transport: custom(
            {
              // The limit holds one payment, so the node refuses each transaction after the first
              // send.
              async request(args) {
                if (
                  sent.includes('eth_sendRawTransactionSync') &&
                  [
                    'eth_estimateGas',
                    'eth_fillTransaction',
                    'eth_sendRawTransactionSync',
                  ].includes(args.method)
                )
                  throw Object.assign(
                    new Error(
                      'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
                    ),
                    { code: 3, data: '0x8a9e71ea' },
                  )
                // The fill of the second payment can find the access key registered, and Viem then
                // reads the nonce and the fees.
                if (args.method === 'eth_getTransactionCount') return '0x8'
                if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
                if (args.method === 'eth_getBlockByNumber')
                  return {
                    baseFeePerGas: '0x1',
                    number: '0x1',
                    timestamp: '0x1',
                  }
                const result = await node.request(args)
                if (args.method !== 'eth_fillTransaction') return result
                // The concurrent payment names a nonce of its own, which the fill keeps.
                const [request] = args.params as [
                  { nonce?: string; nonceKey?: string },
                ]
                const { nonce = '0x7', nonceKey = '0x0' } = request
                return { ...result, tx: { ...result.tx, nonce, nonceKey } }
              },
            },
            { retryCount: 0 },
          ),
        }),
      ],
      store,
      url,
    })
    await accounts.session.get()

    const pay = () =>
      accounts
        .pay({
          amount: '3',
          to: '0x0000000000000000000000000000000000000001',
          token,
        })
        .then(
          () => 'paid',
          (error: Error) => error.name,
        )
    const results = await Promise.all([pay(), pay()])

    expect({
      requests,
      results: results.toSorted(),
      sends: sent.filter((method) => method === 'eth_sendRawTransactionSync')
        .length,
    }).toMatchInlineSnapshot(`
      {
        "requests": [
          "/device/code",
        ],
        "results": [
          "Accounts.RequestError",
          "paid",
        ],
        "sends": 1,
      }
    `)
  })

  test('requests a new access key at a retry for the old lifetime or expiry, and for at least the time that the approval and the deposit can take', async () => {
    const token = '0x20c0000000000000000000000000000000000001' as const
    const requested: (number | undefined)[] = []
    const tempoId = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        const encoded = new URLSearchParams(body).get('key_authorization')
        const authorization = encoded
          ? (JSON.parse(Base64.toString(encoded)) as { expiry?: number })
          : undefined
        requested.push(authorization?.expiry)
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'invalid_request' }))
      })
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url =
      'http://127.0.0.1:' + (tempoId.address() as { port: number }).port
    const refusals = {
      balance: Object.assign(new Error('execution reverted'), {
        code: 3,
        data: encodeErrorResult({
          abi: Abis.tip20,
          args: [1_000_000n, 3_000_000n, token],
          errorName: 'InsufficientBalance',
        }),
      }),
      limit: Object.assign(
        new Error(
          'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
        ),
        { code: 3, data: '0x8a9e71ea' },
      ),
    }

    /** Returns the minutes until the expiry that the retry requests for an access key. */
    async function minutes(options: {
      /** The seconds until the old access key's expiry. */
      expiry: number
      lifetime: number
      refusal: keyof typeof refusals
    }) {
      const { expiry, lifetime, refusal } = options
      requested.length = 0
      const store = Store.memory()
      await store.setItem(
        'tempo-id:session:' + JSON.stringify([url, 'cli:acme-example', 42431]),
        {
          state: {
            session: Session.from({
              accessKey: {
                ...createAccessKey({
                  chainId: 42431,
                  expiry,
                  limits: [{ limit: 10_000_000n, token }],
                  owner: Secp256k1.randomPrivateKey(),
                }),
                lifetime,
              },
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'cli:acme-example',
        plugins: [
          device({ onCode: () => {} }),
          viem({
            transport: custom(
              {
                request(args: { method: string }) {
                  if (args.method === 'eth_chainId')
                    return Promise.resolve('0xa5bf')
                  if (args.method === 'eth_call')
                    return Promise.reject(new Error('rpc unavailable'))
                  return Promise.reject(refusals[refusal])
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store,
        url,
      })
      await accounts.session.get()
      const now = Date.now() / 1000
      await accounts.viem
        .sendTransactionSync({
          ...Actions.token.transfer.call({
            amount: 3_000_000n,
            to: '0x00000000000000000000000000000000000000b0',
            token,
          }),
          feeToken: token,
        })
        .catch(() => undefined)
      return requested.map((value) =>
        value === undefined ? 'none' : Math.round((value - now) / 60),
      )
    }

    expect({
      'deposit, 15 minutes left': await minutes({
        expiry: 15 * 60,
        lifetime: 2 * 60 * 60,
        refusal: 'balance',
      }),
      'deposit, 25 minutes left': await minutes({
        expiry: 25 * 60,
        lifetime: 2 * 60 * 60,
        refusal: 'balance',
      }),
      'deposit, lifetime of 2 minutes': await minutes({
        expiry: 60,
        lifetime: 120,
        refusal: 'balance',
      }),
      'limit, 15 minutes left': await minutes({
        expiry: 15 * 60,
        lifetime: 2 * 60 * 60,
        refusal: 'limit',
      }),
      'limit, lifetime of 2 minutes': await minutes({
        expiry: 60,
        lifetime: 120,
        refusal: 'limit',
      }),
      'limit, lifetime that ended before the response': await minutes({
        expiry: 60,
        lifetime: -5,
        refusal: 'limit',
      }),
    }).toMatchInlineSnapshot(`
      {
        "deposit, 15 minutes left": [
          120,
        ],
        "deposit, 25 minutes left": [
          25,
        ],
        "deposit, lifetime of 2 minutes": [
          21,
        ],
        "limit, 15 minutes left": [
          15,
        ],
        "limit, lifetime of 2 minutes": [
          11,
        ],
        "limit, lifetime that ended before the response": [
          11,
        ],
      }
    `)
  })

  test('pay preserves the transaction error when a transport failure of the send resembles a concurrent abort', async () => {
    const native = new NativeAbortController()
    const text = new AbortController()
    const errors: unknown[] = []
    for (const controller of [native, text]) {
      const node = payTransport({ sent: [], sponsored: true })({
        retryCount: 0,
      })
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [
          viem({
            transport: custom(
              {
                request(args) {
                  if (args.method !== 'eth_sendRawTransactionSync')
                    return node.request(args)
                  if (controller === native) {
                    native.abort()
                    return Promise.reject(
                      new DOMException('Transport cancelled', 'AbortError'),
                    )
                  }
                  text.abort('cancelled')
                  return Promise.reject('cancelled')
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store: Store.memory(),
      })
      const session = Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      })

      await accounts
        .pay({
          amount: '5',
          session,
          signal: controller.signal as AbortSignal,
          to: '0x0000000000000000000000000000000000000001',
          token: '0x20c0000000000000000000000000000000000000',
        })
        .catch((error: unknown) =>
          errors.push(error instanceof Error ? error.name : error),
        )
    }

    expect(errors).toMatchInlineSnapshot(`
      [
        "ContractFunctionExecutionError",
        "ContractFunctionExecutionError",
      ]
    `)
  })

  test('pay rejects with the reason of its signal, or of the signal of `retry`, that aborts during the device grant of a spent limit', async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const tempoId = Http.createServer((request, response) => {
      const url = `http://${request.headers.host}`
      const code = request.url === '/device/code'
      response.writeHead(code ? 200 : 400, {
        'content-type': 'application/json',
      })
      response.end(
        JSON.stringify(
          code
            ? {
                device_code: 'device-code',
                expires_in: 300,
                interval: 1,
                user_code: 'BCDF-GHJK',
                verification_uri: `${url}/device`,
                verification_uri_complete: `${url}/device?code=BCDF-GHJK`,
              }
            : { error: 'authorization_pending' },
        ),
      )
    })
    await new Promise<void>((resolve) =>
      tempoId.listen(0, '127.0.0.1', resolve),
    )
    onTestFinished(
      () => new Promise<void>((resolve) => tempoId.close(() => resolve())),
    )
    const url = `http://127.0.0.1:${(tempoId.address() as { port: number }).port}`

    /** Pays above the limit, and aborts once the grant shows its code. Returns the rejection. */
    async function reject(options: {
      abort: () => void
      retry?: AbortSignal | undefined
      signal?: AbortSignal | undefined
    }) {
      const { abort, retry, signal } = options
      const store = Store.memory()
      await store.setItem(
        `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 4217])}`,
        {
          state: {
            session: Session.from({
              accessKey: createAccessKey({
                chainId: 4217,
                limits: [{ limit: 5_000_000n, token }],
                owner: Secp256k1.randomPrivateKey(),
              }),
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'cli:acme-example',
        plugins: [
          device({ onCode: abort }),
          viem({
            ...(retry ? { retry: { signal: retry } } : {}),
            // The node refuses each transaction for the access key's spent limit.
            transport: custom(
              {
                request(args) {
                  if (args.method === 'eth_chainId')
                    return Promise.resolve('0x1079')
                  return Promise.reject(
                    Object.assign(
                      new Error(
                        'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
                      ),
                      { code: 3, data: '0x8a9e71ea' },
                    ),
                  )
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store,
        url,
      })
      await accounts.session.get()

      return await accounts
        .pay({
          amount: '6',
          signal,
          to: '0x0000000000000000000000000000000000000001',
          token,
        })
        .catch((error: unknown) => error)
    }
    const results: Record<string, unknown> = {}

    for (const [name, reason] of [
      ['error', new Error('The app cancelled the payment.')],
      ['none', undefined],
      ['null', null],
      ['text', 'cancelled'],
    ] as const) {
      const controller = new AbortController()
      results[name] = await reject({
        abort: () => controller.abort(reason),
        signal: controller.signal,
      })
    }
    // React Native's `AbortSignal` has no `reason`.
    const native = new NativeAbortController()
    results.native = await reject({
      abort: () => native.abort(),
      signal: native.signal as AbortSignal,
    })
    const retry = new AbortController()
    results.retry = await reject({
      abort: () => retry.abort(new Error('The program ends.')),
      retry: retry.signal,
    })

    expect(
      Object.fromEntries(
        Object.entries(results).map(([name, error]) => [name, String(error)]),
      ),
    ).toMatchInlineSnapshot(`
      {
        "error": "Error: The app cancelled the payment.",
        "native": "AbortError: The operation was aborted.",
        "none": "AbortError: This operation was aborted",
        "null": "null",
        "retry": "Error: The program ends.",
        "text": "cancelled",
      }
    `)
  })

  test('pay rejects with AccessKeyRequiredError outside a page for an access key that the chain holds expired or does not hold, as for a revoked one', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const token = Tokens.ousd(4217).address
    const errors: Record<string, string | undefined> = {}

    for (const name of ['KeyAlreadyRevoked', 'KeyExpired', 'KeyNotFound']) {
      const store = Store.memory()
      // The device's clock reads the access key as live, while the chain refuses it.
      await store.setItem(
        'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",4217]',
        {
          state: {
            session: Session.from({
              accessKey: createAccessKey({
                chainId: 4217,
                limits: [{ limit: 100_000_000n, token }],
                owner,
              }),
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'tempo-example-mobile',
        plugins: [
          viem({
            transport: custom(
              {
                request(args) {
                  if (args.method === 'eth_chainId')
                    return Promise.resolve('0x1079')
                  return Promise.reject(
                    Object.assign(
                      new Error(
                        `execution reverted: Account keychain error: ${name}(${name})`,
                      ),
                      { code: 3 },
                    ),
                  )
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
      await accounts.session.get()

      const error = await accounts
        .pay({
          amount: '1',
          to: '0x000000000000000000000000000000000000dEaD',
          token: 'ousd',
        })
        .then(
          () => undefined,
          (error: Error) => error,
        )
      errors[name] = error?.name
    }

    expect(errors).toMatchInlineSnapshot(`
      {
        "KeyAlreadyRevoked": "Accounts.AccessKeyRequiredError",
        "KeyExpired": "Accounts.AccessKeyRequiredError",
        "KeyNotFound": "Accounts.AccessKeyRequiredError",
      }
    `)
  })

  test('releases the hold of a registration once the node refuses its fill for a revoked access key, so the next payment fills at once', async () => {
    const memory = Store.memory()
    const log: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({
          store: Store.from({
            ...memory,
            lock: (key, fn, options) =>
              memory.lock!(key, fn, options).finally(() => {
                if (key.endsWith(':hold')) log.push('released')
              }),
          }),
        }),
        viem({
          transport: custom(
            {
              request(args) {
                if (args.method === 'eth_chainId')
                  return Promise.resolve('0x1079')
                log.push(args.method)
                return Promise.reject(
                  Object.assign(
                    new Error(
                      'keychain precompile error: Account keychain error: KeyAlreadyRevoked(KeyAlreadyRevoked)',
                    ),
                    { code: -32003 },
                  ),
                )
              },
            },
            { retryCount: 0 },
          ),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    // The instance holds no mark of the access key, as in a new isolate, so the fill carries the
    // authorization.
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [{ limit: 100_000_000n, token: Tokens.ousd(4217).address }],
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x000000000000000000000000000000000000dEaD',
        token: 'ousd',
      })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )
    // A hold that waits for a signature lasts 1 second.
    await expect
      .poll(() => log.includes('released'), { interval: 10, timeout: 500 })
      .toBe(true)

    expect({ error, log }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.AccessKeyRequiredError",
        "log": [
          "eth_fillTransaction",
          "released",
        ],
      }
    `)
  })

  test('pay sends one fill for a registered access key that the chain holds revoked, and no fallback reads of the nonce, the fees, or the gas', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const token = Tokens.ousd(4217).address
    const store = Store.memory()
    const accessKey = createAccessKey({
      chainId: 4217,
      limits: [{ limit: 100_000_000n, token }],
      owner,
    })
    const address = KeyAuthorization.fromRpc(accessKey.keyAuthorization).address
    const name = `tempo-id:registered:${JSON.stringify([4217, accessKey.account.toLowerCase(), address.toLowerCase()])}`
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",4217]',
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
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'tempo-example-mobile',
      plugins: [
        viem({
          // The node refuses each call of the access key, as Tempo's node refuses a revoked one.
          transport: custom(
            {
              request(args) {
                if (args.method === 'eth_chainId')
                  return Promise.resolve('0x1079')
                sent.push(args.method)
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
          ),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    // An earlier transaction registered the access key, so the fill carries no key authorization.
    const { keyAuthorizationManager } = accounts.viem
      .account as Account.AccessKeyAccount
    await keyAuthorizationManager!.remove({
      accessKey: address,
      address: accessKey.account,
      chainId: 4217,
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()

    const error = await accounts
      .pay({
        amount: '1',
        to: '0x000000000000000000000000000000000000dEaD',
        token: 'ousd',
      })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )

    expect({ error, sent }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.AccessKeyRequiredError",
        "sent": [
          "eth_fillTransaction",
        ],
      }
    `)
  })

  test.each(['this copy of Viem', 'another copy of Viem'] as const)(
    'pay sends two fills with a fixed session whose registered access key the chain holds revoked, without a store, and no fallback reads of the nonce, the fees, or the gas, through a transport of %s',
    async (copy) => {
      const token = Tokens.ousd(4217).address
      const sent: string[] = []
      // The node refuses the key authorization of a registered access key first, then the revoked
      // access key.
      const provider = {
        request(args: {
          method: string
          params?: readonly { keyAuthorization?: unknown }[]
        }) {
          if (args.method === 'eth_chainId') return Promise.resolve('0x1079')
          sent.push(args.method)
          if (args.method === 'eth_getBlockByNumber')
            return Promise.resolve({
              baseFeePerGas: '0x1',
              number: '0x1',
            })
          if (args.method === 'eth_getTransactionCount')
            return Promise.resolve('0x0')
          if (args.method === 'eth_maxPriorityFeePerGas')
            return Promise.resolve('0x1')
          const refusal = args.params?.[0]?.keyAuthorization
            ? 'keychain precompile error: Account keychain error: KeyAlreadyExists(KeyAlreadyExists)'
            : 'keychain validation failed: AccountKeychainError(KeyAlreadyRevoked(KeyAlreadyRevoked))'
          return Promise.reject(
            Object.assign(new Error(refusal), {
              code: -32003,
              details: refusal,
            }),
          )
        },
      }
      const own = custom(provider, { retryCount: 0 })
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [
          viem({
            transport:
              copy === 'this copy of Viem'
                ? own
                : // The errors of another copy extend no class of this one.
                  (parameters) => ({
                    ...own(parameters),
                    request: (args) => provider.request(args as never) as never,
                  }),
          }),
        ],
        url: 'http://127.0.0.1:9',
      })
      const session = Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          limits: [{ limit: 100_000_000n, token }],
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      })

      const error = await accounts
        .pay({
          amount: '1',
          session,
          to: '0x000000000000000000000000000000000000dEaD',
          token: 'ousd',
        })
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

  test('ignores a falsy client feeToken of 0n when raising the limit of a retried standalone transfer', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const path = '0x20c0000000000000000000000000000000000000' as const
    const ousd = Tokens.ousd(4217).address
    const accessKey = createAccessKey({
      chainId: 4217,
      limits: [
        { limit: 1_000_000n, token: path },
        { limit: 1_000_000n, token: ousd },
      ],
      owner,
    })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",4217]',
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
    const requested: unknown[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'cli:acme-example',
      fetch: (_input, init) => {
        const encoded = new URLSearchParams(String(init?.body ?? '')).get(
          'key_authorization',
        )
        if (encoded) {
          const parsed = JSON.parse(Base64.toString(encoded)) as {
            limits?: unknown
          }
          requested.push(parsed.limits)
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'access_denied' }), {
            headers: { 'content-type': 'application/json' },
            status: 400,
          }),
        )
      },
      plugins: [
        device({ onCode: () => {} }),
        viem({
          chain: tempo.extend({ feeToken: ousd }),
          transport: custom({
            request(args) {
              if (args.method === 'eth_chainId')
                return Promise.resolve('0x1079')
              if (args.method === 'eth_call')
                return Promise.resolve(`0x${'00'.repeat(32)}`)
              return Promise.reject(
                Object.assign(
                  new Error(
                    'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
                  ),
                  { code: 3, data: '0x8a9e71ea' },
                ),
              )
            },
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const client = accounts.viem({ feeToken: 0n })

    await client.token
      .transferSync({
        amount: 1_000_000n,
        to: '0x000000000000000000000000000000000000dEaD',
        token: path,
      })
      .catch(() => undefined)

    expect(requested).toMatchInlineSnapshot(`
      [
        [
          {
            "limit": "0xf4240",
            "token": "0x20C0000000000000000000000000000000000000",
          },
          {
            "limit": "0xf4240",
            "token": "0x20c0000000000000000000006a37DA5C996874BE",
          },
        ],
      ]
    `)
  })

  test('raises the limit of a retried standalone transfer at the limit for fees only when the fee manager names no other fee token of the account', async () => {
    const path = '0x20c0000000000000000000000000000000000000' as const
    const ousd = Tokens.ousd(4217).address
    // Each result of the deployless multicall of the token's metadata, which reads the `USD`
    // currency. A string result also decodes as each numeric field.
    const usd = encodeFunctionResult({
      abi: Abis.tip20,
      functionName: 'currency',
      result: 'USD',
    })
    const metadata = encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: Array.from({ length: 6 }, () => ({
        returnData: usd,
        success: true,
      })),
    })
    const retry = async (preferred: `0x${string}`) => {
      const store = Store.memory()
      const owner = Secp256k1.randomPrivateKey()
      const accessKey = createAccessKey({
        chainId: 4217,
        limits: [{ limit: 1_000_000n, token: path }],
        owner,
      })
      await store.setItem(
        'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",4217]',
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
      const requested: unknown[] = []
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'cli:acme-example',
        fetch: (_input, init) => {
          const encoded = new URLSearchParams(String(init?.body ?? '')).get(
            'key_authorization',
          )
          if (encoded)
            requested.push(
              (JSON.parse(Base64.toString(encoded)) as { limits?: unknown })
                .limits,
            )
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'access_denied' }), {
              headers: { 'content-type': 'application/json' },
              status: 400,
            }),
          )
        },
        plugins: [
          device({ onCode: () => {} }),
          viem({
            transport: custom({
              request(args: { method: string; params?: unknown }) {
                const [first] = (args.params ?? []) as readonly {
                  to?: string | undefined
                }[]
                if (args.method === 'eth_chainId')
                  return Promise.resolve('0x1079')
                if (args.method !== 'eth_call')
                  return Promise.reject(
                    Object.assign(
                      new Error(
                        'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
                      ),
                      { code: 3, data: '0x8a9e71ea' },
                    ),
                  )
                if (!first?.to) return Promise.resolve(metadata)
                // The fee manager's `userTokens` of the account.
                if (first.to.toLowerCase() === Addresses.feeManager)
                  return Promise.resolve(
                    `0x${preferred.slice(2).padStart(64, '0')}`,
                  )
                return Promise.resolve(`0x${'00'.repeat(32)}`)
              },
            }),
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
      await accounts.session.get()

      await accounts.viem.token
        .transferSync({
          amount: 1_000_000n,
          to: '0x000000000000000000000000000000000000dEaD',
          token: path,
        })
        .catch(() => undefined)
      return requested
    }

    const requested = {
      otherFeeToken: await retry(ousd),
      sameFeeToken: await retry(path),
      unset: await retry('0x0000000000000000000000000000000000000000'),
    }

    expect(requested).toMatchInlineSnapshot(`
      {
        "otherFeeToken": [
          [
            {
              "limit": "0xf4240",
              "token": "0x20C0000000000000000000000000000000000000",
            },
          ],
        ],
        "sameFeeToken": [
          [
            {
              "limit": "0x10c8e0",
              "token": "0x20C0000000000000000000000000000000000000",
            },
          ],
        ],
        "unset": [
          [
            {
              "limit": "0x10c8e0",
              "token": "0x20C0000000000000000000000000000000000000",
            },
          ],
        ],
      }
    `)
  })

  test('throws SignedOutError that names the `session` override for an instance without a store outside a browser, which keeps no session of a sign-in', async () => {
    const accounts = Accounts.create({
      clientId: 'https://app.example',
      plugins: [viem()],
    })
    await accounts.session.get()

    const error = (() => {
      try {
        return accounts.viem.account.address
      } catch (error) {
        return error
      }
    })()

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The instance keeps no session without a \`store\` outside a browser. Pass the sign-in's session as \`session\`, or create the instance with a \`store\`.]`,
    )
  })
  test('throws SignedOutError that names `session.get` while the saved session is unread, and the sign-in once the read finds none', async () => {
    const accounts = Accounts.create({
      clientId: 'cli:acme-example',
      plugins: [viem()],
      store: Store.memory(),
    })
    const read = () => {
      try {
        return accounts.viem.account.address
      } catch (error) {
        return error
      }
    }

    // A new run of a CLI sends before it reads the saved session.
    const unread = read()
    await accounts.session.get()
    const signedOut = read()

    expect(unread).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account holds no session while the instance reads the saved session or a sign-in runs. Await \`session.get()\` or the sign-in before sending.]`,
    )
    expect(signedOut).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test('runs an action that the app holds across switchChain on the selected chain', async () => {
    const store = Store.memory()
    const owners = [Secp256k1.randomPrivateKey(), Secp256k1.randomPrivateKey()]
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({ chainId: 4217, owner: owners[0]! }),
            accessKeys: [
              createAccessKey({ chainId: 42431, owner: owners[1]! }),
            ],
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const getAddresses = accounts.getAddresses

    await accounts.switchChain({ chainId: 42431 })
    const [address] = await getAddresses()

    expect(
      Address.isEqual(
        address!,
        Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owners[1]! }),
        ),
      ),
    ).toMatchInlineSnapshot(`true`)
  })

  test("sends the session's access token to the `relay` route, and none while signed out", async () => {
    const route = relayRoute()
    const signedOut = relayInstance({
      fetch: route.fetch,
      store: Store.memory(),
    })
    const signedIn = relayInstance({
      fetch: route.fetch,
      store: await sessionStore(),
    })
    await Promise.all([signedOut.session.get(), signedIn.session.get()])

    await fill(signedOut)
    await fill(signedIn)

    expect(route.authorizations).toMatchInlineSnapshot(`
      [
        null,
        "Bearer access-token",
      ]
    `)
  })

  test("sends no access token to a relay at another origin, from a fixed session, or over the URL's own credentials", async () => {
    const route = relayRoute()
    const store = await sessionStore()
    const other = relayInstance({
      fetch: route.fetch,
      relay: 'https://relay.example/relay',
      store,
    })
    const own = relayInstance({ fetch: route.fetch, store })
    const credentials = relayInstance({
      fetch: route.fetch,
      relay: 'https://user:secret@app.example.com/relay',
      store,
    })
    await Promise.all([
      other.session.get(),
      own.session.get(),
      credentials.session.get(),
    ])
    const fixed = own.viem({
      session: {
        accessKey: createAccessKey({
          chainId: 42431,
          owner: Secp256k1.randomPrivateKey(),
        }),
      },
    })

    await fill(other)
    await fixed.request({
      method: 'eth_fillTransaction',
      params: [{}],
    } as never)
    await fill(credentials)

    expect(route.authorizations).toMatchInlineSnapshot(`
      [
        null,
        null,
        "Basic dXNlcjpzZWNyZXQ=",
      ]
    `)
  })

  test("sends the session's access token to a relay at another origin with `credentials: 'include'`", async () => {
    const route = relayRoute()
    const accounts = relayInstance({
      fetch: route.fetch,
      relay: { credentials: 'include', url: 'https://api.example/relay' },
      store: await sessionStore(),
    })
    await accounts.session.get()

    await fill(accounts)

    expect(route.authorizations).toMatchInlineSnapshot(`
      [
        "Bearer access-token",
      ]
    `)
  })

  test("sends each fill to the relay once, with the access token, when the instance's `fetch` rejects with an `Error` offline, as Expo's does", async () => {
    // Viem sends a failed fill 4 times. A `fetch` of a browser or Node rejects with a `TypeError`,
    // and Expo's with an `Error`.
    const offline = async (error: Error) => {
      const authorizations: (string | null)[] = []
      const accounts = relayInstance({
        fetch: (_, init) => {
          authorizations.push(new Headers(init?.headers).get('authorization'))
          return Promise.reject(error)
        },
        store: await sessionStore(),
      })
      await accounts.session.get()
      await fill(accounts).catch(() => undefined)
      return authorizations
    }

    const [expo, browser] = await Promise.all([
      offline(new Error('fetch failed: The connection appears to be offline.')),
      offline(new TypeError('Failed to fetch')),
    ])

    expect({ browser, expo }).toMatchInlineSnapshot(`
      {
        "browser": [
          "Bearer access-token",
          "Bearer access-token",
          "Bearer access-token",
          "Bearer access-token",
        ],
        "expo": [
          "Bearer access-token",
          "Bearer access-token",
          "Bearer access-token",
          "Bearer access-token",
        ],
      }
    `)
  })

  test('sends a fill to the relay without a token after a store that fails the read of the session', async () => {
    const route = relayRoute()
    const store = await sessionStore()
    const accounts = relayInstance({
      fetch: route.fetch,
      store: {
        ...store,
        getItem: () => Promise.reject(new Error('The device is locked.')),
      },
    })

    await fill(accounts)

    expect(route.authorizations).toMatchInlineSnapshot(`
      [
        null,
      ]
    `)
  })

  test("sends no fill through the relay's `fetch` for a `relay` object without a URL, such as from an unset variable", async () => {
    const route = relayRoute()
    const store = await sessionStore()
    const empty = relayInstance({
      fetch: route.fetch,
      relay: { credentials: 'include', url: '' },
      store,
    })
    const unset = relayInstance({
      fetch: route.fetch,
      relay: { credentials: 'include', url: undefined as never },
      store,
    })
    await Promise.all([empty.session.get(), unset.session.get()])

    // The chain's transport, a closed port, receives each fill.
    const errors = await Promise.all(
      [empty, unset].map((accounts) =>
        fill(accounts).then(
          () => undefined,
          (error: Error) => error.name,
        ),
      ),
    )

    expect({ authorizations: route.authorizations, errors })
      .toMatchInlineSnapshot(`
        {
          "authorizations": [],
          "errors": [
            "HttpRequestError",
            "HttpRequestError",
          ],
        }
      `)
  })

  test('sends the token of a session without a refresh token until it expires', async () => {
    const route = relayRoute()
    const accounts = relayInstance({
      fetch: route.fetch,
      store: await sessionStore({ expiresAt: Date.now() + 10_000 }),
    })
    await accounts.session.get()

    await fill(accounts)

    expect(route.authorizations).toMatchInlineSnapshot(`
      [
        "Bearer access-token",
      ]
    `)
  })

  test('refuses a transaction of an account read before its expired session emptied, with SignedOutError', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    // At least a second before the access key expires, so the client reads it while it lives.
    const accessKey = createAccessKey({ chainId: 4217, expiry: 2, owner })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    // A caller holds the signer of the live session, as Viem's actions do across awaits.
    const { signTransaction } = accounts.viem.account

    await expect
      .poll(() => AccessKey.expired(accessKey), { timeout: 5_000 })
      .toBe(true)
    const emptied = await accounts.session.get()
    const error = await signTransaction({
      calls: [{ data: '0x', to: '0x0000000000000000000000000000000000000001' }],
      chainId: 4217,
      gas: 100_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      nonce: 0,
      type: 'tempo',
    } as never).catch((error: unknown) => error)

    expect({ emptied, error }).toMatchInlineSnapshot(`
      {
        "emptied": undefined,
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
      }
    `)
  })

  test('refuses a transfer of a session whose access key expired after the read, with SignedOutError before the node receives it', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    // At least a second before the access key expires, so the instance reads it while it lives.
    const accessKey = createAccessKey({ chainId: 4217, expiry: 2, owner })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    // If the clock passes the access key's expiry first, the status shows `signedIn` until its own
    // timer runs. The test waits for the status.
    await expect
      .poll(() => accounts.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')

    // The status shows the sign-out once the access key expired, so a change of an access key reads
    // the client's account as signed out, and sends no request.
    const revoked = await accounts.accessKey
      .revoke({ accessKey: '0x0000000000000000000000000000000000000002' })
      .catch((error: unknown) => (error as Error).name)
    // The app sends without a read of the session in between, such as at a tap after a day.
    const error = await accounts.token
      .transferSync({
        amount: 1n,
        feeToken: '0x20c0000000000000000000000000000000000000',
        gas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => error)

    expect({ error, sent }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "sent": [],
      }
    `)
    expect(revoked).toMatchInlineSnapshot(`"Accounts.SignedOutError"`)
  })

  test('rejects a transfer of a session without an access key on the chain with AccessKeyRequiredError before the node receives a fill, also through a standalone action', async () => {
    const store = Store.memory()
    // The session's only access key is on another chain, so the owner signs here, and no
    // transaction signs.
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 42431,
              owner: Secp256k1.randomPrivateKey(),
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const parameters = {
      amount: 1n,
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    } as const

    const own = await accounts.token
      .transferSync(parameters)
      .catch((error: unknown) => error)
    // A standalone action, such as the one of wagmi/tempo, wraps the error in Viem's own.
    const standalone = await Actions.token
      .transferSync(accounts.viem, parameters)
      .catch((error: BaseError) => error.walk())
    const transfers = [...sent]
    // An estimate signs nothing, so it still fills.
    await accounts.token.transfer
      .estimateGas({
        ...parameters,
        account: accounts.viem.account,
        chain: accounts.viem.chain,
      })
      .catch(() => undefined)

    expect({ estimate: sent[0], own, standalone, transfers })
      .toMatchInlineSnapshot(`
      {
        "estimate": "eth_fillTransaction",
        "own": [Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.],
        "standalone": [Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.],
        "transfers": [],
      }
    `)
  })

  test("keeps the plugin's nonce of a fixed session's transaction and the chain's own fields, with feeToken", async () => {
    const store = Store.memory()
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const nonceKeys: (string | undefined)[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({ store }),
        viem({
          // A spread copy of a Tempo chain keeps the original's extend, which Viem's client calls for feeToken.
          chain: {
            ...tempo,
            rpcUrls: { default: { http: ['http://127.0.0.1:9'] } },
          },
          feeToken: '0x20c0000000000000000000000000000000000000',
          // Nothing listens at the URL, so the transport records each fill that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as {
                method: string
                params: readonly [{ nonceKey?: string }]
              }
              if (body.method === 'eth_fillTransaction')
                nonceKeys.push(body.params[0].nonceKey)
            },
            retryCount: 0,
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const client = accounts.viem({ session })
    // The chain holds the access key, so the transaction attaches no key authorization.
    await (
      client.account as Account.AccessKeyAccount
    ).keyAuthorizationManager!.remove({
      accessKey: KeyAuthorization.fromRpc(session.accessKey!.keyAuthorization)
        .address,
      address: session.accessKey!.account,
      chainId: 4217,
    })

    await client.token
      .transfer({
        amount: 1n,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch(() => undefined)

    expect({
      nonceKey: nonceKeys[0],
      rpcUrls: client.chain.rpcUrls.default.http,
    }).toMatchInlineSnapshot(`
      {
        "nonceKey": "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "rpcUrls": [
          "http://127.0.0.1:9",
        ],
      }
    `)
  })

  test("keeps the expiring nonce of a fixed session's transaction that fills again without the key authorization of an access key that another instance registered", async () => {
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    type Fill = {
      authorization: boolean
      nonce: string | undefined
      nonceKey: string | undefined
      validBefore: number
    }
    const fills: Fill[] = []
    // The chain holds the access key, which the instance does not read from its store.
    const server = Http.createServer((request, response) => {
      // Node ignores the listener's promise, so a body that fails to parse ends the connection.
      void Consumers.json(request).then(
        async (body) => {
          const { id, method, params } = body as {
            id: number
            method: string
            params: readonly [
              {
                keyAuthorization?: unknown
                nonce?: string
                nonceKey?: string
                validBefore?: string
              },
            ]
          }
          const registered =
            method === 'eth_fillTransaction' && !!params[0].keyAuthorization
          if (method === 'eth_fillTransaction')
            fills.push({
              authorization: registered,
              nonce: params[0].nonce,
              nonceKey: params[0].nonceKey,
              validBefore: Number(params[0].validBefore),
            })
          // The refusal arrives a second later, so a deadline that starts again is a later one.
          if (registered)
            await expect
              .poll(() => Math.floor(Date.now() / 1000) + 270, {
                timeout: 5_000,
              })
              .toBeGreaterThan(Number(params[0].validBefore))
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              error: {
                code: -32003,
                message: registered
                  ? 'Account keychain error: KeyAlreadyExists(KeyAlreadyExists)'
                  : 'unavailable',
              },
              id,
              jsonrpc: '2.0',
            }),
          )
        },
        () => response.destroy(),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const { port } = server.address() as AddressInfo
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({ store: Store.memory() }),
        viem({
          transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })

    await accounts
      .viem({ session })
      .token.transfer({
        amount: 1n,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch(() => undefined)

    const [first, second] = fills
    expect({
      authorization: fills.map((fill) => fill.authorization),
      // Without a nonce, the node fills the same one for each transaction.
      kept: first?.nonce !== undefined && first.nonce === second?.nonce,
      later: second!.validBefore > first!.validBefore,
      nonceKeys: fills.map((fill) => fill.nonceKey),
    }).toMatchInlineSnapshot(`
      {
        "authorization": [
          true,
          false,
        ],
        "kept": true,
        "later": true,
        "nonceKeys": [
          "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
          "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        ],
      }
    `)
  })

  test("keeps the nonce of a fixed session's first transaction to the node where an expiring nonce would end it too early", async () => {
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const nonceKeys: (string | undefined)[] = []
    // Each call takes an instance of its own, since one that holds a refused transaction in flight
    // gives the next one an expiring nonce.
    const create = () =>
      Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [
          backend({ store: Store.memory() }),
          viem({
            transport: custom(
              {
                // oxlint-disable-next-line typescript/require-await
                async request(args: { method: string; params?: unknown }) {
                  if (args.method === 'eth_fillTransaction')
                    nonceKeys.push(
                      (args.params as readonly [{ nonceKey?: string }])[0]
                        .nonceKey,
                    )
                  // The refusal ends each transaction, so no fill waits for an earlier one to land.
                  throw Object.assign(new Error('execution reverted'), {
                    code: 3,
                  })
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        url: 'http://127.0.0.1:9',
      })
    /** Returns the nonce key of the fill that `fn` sends. */
    const nonceKeyOf = async (
      fn: (
        client: ReturnType<ReturnType<typeof create>['viem']>,
      ) => Promise<unknown>,
    ) => {
      nonceKeys.length = 0
      await fn(create().viem({ session })).catch(() => undefined)
      return nonceKeys[0] ?? 'protocol'
    }
    const now = Math.floor(Date.now() / 1000)

    expect({
      later: await nonceKeyOf((client) =>
        client.sendTransaction({ ...transaction, validBefore: now + 3600 }),
      ),
      prepared: await nonceKeyOf((client) =>
        client.prepareTransactionRequest(transaction),
      ),
      scheduled: await nonceKeyOf((client) =>
        client.sendTransaction({ ...transaction, validAfter: now + 600 }),
      ),
      soon: await nonceKeyOf((client) =>
        client.sendTransaction({ ...transaction, validBefore: now + 60 }),
      ),
    }).toMatchInlineSnapshot(`
      {
        "later": "protocol",
        "prepared": "protocol",
        "scheduled": "protocol",
        "soon": "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      }
    `)
  })

  test('gives a coordinated transaction of a fixed session no expiring nonce, since its other owners approve it later', async () => {
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [backend({ store: Store.memory() }), viem()],
      url: 'http://127.0.0.1:9',
    })
    const client = accounts.viem({ session })
    const [prepare] = client.chain.prepareTransactionRequest as unknown as [
      (
        request: object,
        args: object,
      ) => Promise<{ nonceKey?: bigint; validBefore?: number }>,
    ]
    const owner = Secp256k1.randomPrivateKey()

    const prepared = await prepare(
      {
        ...transaction,
        account: {
          ...client.account,
          delegate: {
            address: `0x${'44'.repeat(20)}`,
            config: {
              owners: [
                { owner: privateKeyToAccount(owner).address, weight: 1 },
              ],
              salt: `0x${'00'.repeat(32)}`,
              threshold: 1,
            },
            owners: [],
          },
        },
        chainId: 4217,
        owner: TempoViem.Account.fromSecp256k1(owner),
        parameters: ['gas', 'nonce', 'sidecars'],
      },
      // The transport states that the node holds configurable accounts, so nothing reads the node.
      {
        client: { transport: { accounts: true } },
        phase: 'beforeFillTransaction',
      },
    )

    expect({
      expiring: prepared.nonceKey === 2n ** 256n - 1n,
      own: prepared.nonceKey !== undefined,
      validBefore: prepared.validBefore,
    }).toMatchInlineSnapshot(`
      {
        "expiring": false,
        "own": true,
        "validBefore": undefined,
      }
    `)
  })

  test('lands the transfers that two processes with `shared` on one `Store.postgres` send at once, and keeps the protocol nonce without `shared` or for an explicit key authorization', async () => {
    const database = new PGlite()
    onTestFinished(() => database.close())
    const owner = Secp256k1.randomPrivateKey()
    // The protocol nonce of the account on the node, which each landed transaction of it raises.
    let nonce = 0
    const fills: string[] = []
    const sending = Promise.withResolvers<void>()
    const filled = Promise.withResolvers<void>()
    // Each process holds its own client of the table, so no memory links the two instances.
    const start = (name: string, shared = true, lock = true) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [
          dialog({ privateKey: owner }),
          viem({
            shared,
            transport: custom(
              {
                async request(args: { method: string; params?: unknown }) {
                  const [first] = (args.params ?? []) as readonly unknown[]
                  if (args.method === 'eth_chainId') return '0xa5bf'
                  if (args.method === 'eth_fillTransaction') {
                    const request = first as Record<string, unknown>
                    fills.push(
                      `${name}:${request.nonceKey ? 'expiring' : 'protocol'}`,
                    )
                    if (name === 'b') filled.resolve()
                    return {
                      raw: '0x',
                      tx: {
                        ...request,
                        chainId: '0xa5bf',
                        gas: '0x186a0',
                        maxFeePerGas: '0x3b9aca00',
                        maxPriorityFeePerGas: '0x1',
                        nonce: request.nonceKey
                          ? '0x0'
                          : `0x${nonce.toString(16)}`,
                        nonceKey: request.nonceKey ?? '0x0',
                        type: '0x76',
                      },
                    }
                  }
                  if (args.method === 'eth_sendRawTransactionSync') {
                    const envelope = TxEnvelopeTempo.deserialize(
                      first as TxEnvelopeTempo.Serialized,
                    )
                    // The first process sends only once the second one filled its transfer.
                    if (name === 'a' && !envelope.keyAuthorization) {
                      sending.resolve()
                      await filled.promise
                    }
                    if (!envelope.nonceKey) {
                      if (Number(envelope.nonce ?? 0n) !== nonce)
                        throw Object.assign(new Error('nonce too low'), {
                          code: -32000,
                        })
                      nonce++
                    }
                    return {
                      blockHash: `0x${'22'.repeat(32)}`,
                      blockNumber: '0x1',
                      contractAddress: null,
                      cumulativeGasUsed: '0x5208',
                      effectiveGasPrice: '0x1',
                      from: `0x${'33'.repeat(20)}`,
                      gasUsed: '0x5208',
                      logs: [],
                      logsBloom: `0x${'00'.repeat(256)}`,
                      status: '0x1',
                      to: `0x${'aa'.repeat(20)}`,
                      transactionHash: `0x${'11'.repeat(32)}`,
                      transactionIndex: '0x0',
                      type: '0x76',
                    }
                  }
                  throw new Error(`Unexpected request: ${args.method}`)
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store: (() => {
          const store = Store.postgres({
            query: (text, values) => database.query(text, [...values]),
          })
          return lock ? store : Store.from({ ...store, lock: undefined })
        })(),
        url: 'http://127.0.0.1:9',
      })
    const send = (accounts: ReturnType<typeof start>) =>
      accounts.viem.sendTransactionSync(transaction).then(
        (receipt) => receipt.status,
        (error: BaseError) => error.shortMessage,
      )
    const a = start('a')
    await a.dialog.signIn()
    // The first transaction registers the access key, so no later one carries its authorization.
    await send(a)
    const b = start('b')
    await b.session.get()
    fills.length = 0

    const first = send(a)
    await sending.promise
    const results = await Promise.all([first, send(b)])
    const c = start('c', false)
    await c.session.get()
    await send(c)
    // Without `lock`, only a transaction that carries no key authorization takes an expiring nonce.
    const d = start('d', true, false)
    const { accessKey } = (await d.session.get())!
    await d.viem.sendTransactionSync({
      ...transaction,
      keyAuthorization: KeyAuthorization.fromRpc(accessKey!.keyAuthorization),
    } as never)

    expect({ fills, results }).toMatchInlineSnapshot(`
      {
        "fills": [
          "a:expiring",
          "b:expiring",
          "c:protocol",
          "d:protocol",
        ],
        "results": [
          "success",
          "success",
        ],
      }
    `)
  })

  test("rejects Viem's standalone transfer with SignedOutError once the access key expired, and reads no account", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    // At least a second before the access key expires, so the instance reads it while it lives.
    const accessKey = createAccessKey({ chainId: 4217, expiry: 2, owner })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await expect
      .poll(() => accounts.session.status.get().status, { timeout: 5_000 })
      .toBe('signedOut')

    const account = (() => {
      try {
        return accounts.viem.account.address
      } catch (error) {
        return error
      }
    })()
    const error = await Actions.token
      .transferSync(accounts.viem, {
        amount: 1n,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => error)

    expect({ account, error, sent }).toMatchInlineSnapshot(`
      {
        "account": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "sent": [],
      }
    `)
  })

  test('empties the session at the refusal of a transfer of an access key that expired, so the status shows the sign-out', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    // At least a second before the access key expires, so the instance reads it while it lives.
    const accessKey = createAccessKey({ chainId: 4217, expiry: 2, owner })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
      chain: 4217,
      clientId: 'https://app.example.com',
      // Nothing listens at the URL, so no request reaches a node.
      plugins: [
        viem({ transport: http('http://127.0.0.1:9', { retryCount: 0 }) }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const statuses: string[] = []
    accounts.session.status.subscribe((status) => statuses.push(status.status))
    await expect
      .poll(() => AccessKey.expired(accessKey), { timeout: 5_000 })
      .toBe(true)

    // A native app sends at a tap after a day, and renders the status, which changed once at the
    // expiry, before or after the refusal.
    const error = await accounts.token
      .transferSync({
        amount: 1n,
        feeToken: '0x20c0000000000000000000000000000000000000',
        gas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => (error as Error).name)

    await expect
      .poll(() => accounts.session.status.get().status, { timeout: 2_000 })
      .toBe('signedOut')
    expect({ error, statuses }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SignedOutError",
        "statuses": [
          "signedOut",
        ],
      }
    `)
  })

  test('empties the session at the refusal of a filled transfer of an access key that expired, so the status shows the sign-out', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    // At least a second before the access key expires, so the instance reads it while it lives.
    const accessKey = createAccessKey({ chainId: 4217, expiry: 2, owner })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await expect
      .poll(() => AccessKey.expired(accessKey), { timeout: 5_000 })
      .toBe(true)

    // The status changes at the expiry, and the store keeps the session, so only the refusal below
    // can empty it.
    await expect
      .poll(() => accounts.session.status.get().status, { timeout: 2_000 })
      .toBe('signedOut')
    expect(
      await store.getItem(
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      ),
    ).toMatchObject({ state: { session: { accessToken: 'access-token' } } })

    // The transfer names no gas, so it ends at the refusal of its fill and its estimate, before
    // any signature.
    const error = await accounts.token
      .transferSync({
        amount: 1n,
        feeToken: '0x20c0000000000000000000000000000000000000',
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => (error as Error).name)

    expect(error).toMatchInlineSnapshot(`"Accounts.SignedOutError"`)
    await expect
      .poll(() => accounts.session.status.get().status, { timeout: 2_000 })
      .toBe('signedOut')
    expect(
      await store.getItem(
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      ),
    ).toMatchInlineSnapshot(`
      {
        "state": {
          "session": undefined,
        },
        "version": 0,
      }
    `)
  })

  test('refuses the estimate of a filled transfer of an access key that expired, also after a newer session reaches the store', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const key =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]'
    // At least a second before the access key expires, so the instance reads it while it lives.
    const accessKey = createAccessKey({ chainId: 4217, expiry: 2, owner })
    await store.setItem(key, {
      state: {
        session: Session.from({
          accessKey,
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    await expect
      .poll(() => AccessKey.expired(accessKey), { timeout: 5_000 })
      .toBe(true)
    // Another context signs in a newer session, which the instance has not read.
    await store.setItem(key, {
      state: {
        session: Session.from({
          accessKey: createAccessKey({
            chainId: 4217,
            expiry: 3600,
            owner: Secp256k1.randomPrivateKey(),
          }),
          accessToken: 'access-token-2',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })

    const error = await accounts.token
      .transferSync({
        amount: 1n,
        feeToken: '0x20c0000000000000000000000000000000000000',
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => (error as Error).name)

    expect({
      error,
      sent: sent.filter((method) =>
        ['eth_estimateGas', 'eth_sendRawTransactionSync'].includes(method),
      ),
    }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.SignedOutError",
        "sent": [],
      }
    `)
  })

  test("refuses an expired access key's estimate only for its own account", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    // At least a second before the access key expires, so the client reads it while it lives.
    const accessKey = createAccessKey({ chainId: 4217, expiry: 2, owner })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          transport: custom({
            request(args) {
              sent.push(args.method)
              return Promise.resolve('0x1')
            },
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const { keyId } = accessKey.keyAuthorization
    const estimate = (from: string) =>
      accounts.viem
        .request({
          method: 'eth_estimateGas',
          params: [{ from, keyId }],
        } as never)
        .then(
          () => 'sent',
          (error: unknown) => (error as Error).name,
        )

    await expect
      .poll(() => AccessKey.expired(accessKey), { timeout: 5_000 })
      .toBe(true)
    const own = await estimate(accessKey.account)
    const other = await estimate('0x0000000000000000000000000000000000000002')

    expect({ other, own, sent }).toMatchInlineSnapshot(`
      {
        "other": "sent",
        "own": "Accounts.SignedOutError",
        "sent": [
          "eth_estimateGas",
        ],
      }
    `)
  })

  test('refuses a transaction of a fixed session whose access key expired, before the node receives it', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // No node listens at the address, so each request that leaves the client fails after its record.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    // A backend holds the session that `backend.get` returned while its access key lived.
    const session = Session.from({
      accessKey: createAccessKey({ chainId: 4217, expiry: -60, owner }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const client = accounts.viem({ session })

    await client.token
      .transferSync({
        amount: 1n,
        to: '0x000000000000000000000000000000000000dEaD',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch(() => undefined)
    // A transaction whose fields are all given fills nothing, so only its signature can refuse it.
    const signed = await client.account
      .signTransaction({
        calls: [
          { data: '0x', to: '0x0000000000000000000000000000000000000001' },
        ],
        chainId: 4217,
        gas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        type: 'tempo',
      } as never)
      .then(
        () => 'signed',
        (error: unknown) => (error as Error).name,
      )

    expect({ sent, signed }).toMatchInlineSnapshot(`
      {
        "sent": [],
        "signed": "Accounts.SignedOutError",
      }
    `)
  })

  test('refuses a transaction of a fixed session whose access key expired while an access key on another chain lives, with AccessKeyRequiredError', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({ chainId: 4217, expiry: -60, owner }),
      accessKeys: [createAccessKey({ chainId: 42431, owner })],
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .viem({ session })
      .account.signTransaction({
        calls: [
          { data: '0x', to: '0x0000000000000000000000000000000000000001' },
        ],
        chainId: 4217,
        gas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        type: 'tempo',
      } as never)
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.]`,
    )
  })

  test("refuses a transaction of a connection whose `accessKey` expired with SignedOutError, since its `accessKeys` are no session's access keys of other chains", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://api.example.com',
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    // An API holds the connection that `connections.connect` returned while its access key lived.
    const accessKey = createAccessKey({ chainId: 4217, expiry: -60, owner })
    const connection = {
      accessKey,
      accessKeys: [accessKey, createAccessKey({ chainId: 42431, owner })],
      clientId: 'https://app.example.com',
      resource: 'https://api.example.com',
      userId: 'user_1',
    }

    const error = await accounts
      .viem({ session: connection })
      .account.signTransaction({
        calls: [
          { data: '0x', to: '0x0000000000000000000000000000000000000001' },
        ],
        chainId: 4217,
        gas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        type: 'tempo',
      } as never)
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.SignedOutError: The client's account is signed out. Sign in before sending.]`,
    )
  })

  test('refuses a transfer of a fixed session whose access keys all expired with SignedOutError before the node receives a fill', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    // The expired access key of another chain drops the expired one of the client's chain, so the
    // client's account holds no access key.
    const session = Session.from({
      accessKey: createAccessKey({ chainId: 4217, expiry: -60, owner }),
      accessKeys: [createAccessKey({ chainId: 42431, expiry: -60, owner })],
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .viem({ session })
      .token.transferSync({
        amount: 1n,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch((error: unknown) => error)

    expect({ error, sent }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.SignedOutError: The client's account is signed out. Sign in before sending.],
        "sent": [],
      }
    `)
  })

  test('refuses a transaction of an access key that expired while an access key on another chain lives, with AccessKeyRequiredError', async () => {
    const store = Store.memory()
    const owners = [Secp256k1.randomPrivateKey(), Secp256k1.randomPrivateKey()]
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            // At least a second before the access key expires, so the client reads it while it lives.
            accessKey: createAccessKey({
              chainId: 4217,
              expiry: 2,
              owner: owners[0]!,
            }),
            accessKeys: [
              createAccessKey({ chainId: 42431, owner: owners[1]! }),
            ],
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const { account } = accounts.viem
    // The client reads its account while the access key lives, then the access key expires.
    void account.address
    const sign = () =>
      account
        .signTransaction({
          calls: [
            { data: '0x', to: '0x0000000000000000000000000000000000000001' },
          ],
          chainId: 4217,
          gas: 100_000n,
          maxFeePerGas: 1n,
          maxPriorityFeePerGas: 1n,
          nonce: 0,
          type: 'tempo',
        } as never)
        .catch((error: unknown) => error)

    await expect
      .poll(async () => (await sign()) instanceof Error, { timeout: 5_000 })
      .toBe(true)

    expect(await sign()).toMatchInlineSnapshot(
      `[Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.]`,
    )
  })
  test("drops the registration mark of the access key that a sign-out ends, which a store that keeps expired entries, such as `expo`'s, would keep for good", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const accessKey = createAccessKey({ chainId: 4217, owner })
    const address = KeyAuthorization.fromRpc(accessKey.keyAuthorization).address
    const name = `tempo-id:registered:${JSON.stringify([4217, accessKey.account.toLowerCase(), address.toLowerCase()])}`
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    // Viem removes the key authorization once the chain registered the access key, which marks it.
    const { keyAuthorizationManager } = accounts.viem
      .account as Account.AccessKeyAccount
    await keyAuthorizationManager!.remove({
      accessKey: address,
      address: accessKey.account,
      chainId: 4217,
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()

    await accounts.signOut()

    await expect.poll(() => store.getItem(name)).toBeUndefined()
  })

  test("reads and writes the registration mark of a fixed session's access key in the store of `backend({ store })`, so a new backend instance attaches no key authorization", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const session = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      accessKey: createAccessKey({ chainId: 4217, owner }),
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const address = KeyAuthorization.fromRpc(
      session.accessKey!.keyAuthorization,
    ).address
    const registration = {
      accessKey: address,
      address: session.accessKey!.account,
      chainId: 4217,
    }
    const name = `tempo-id:registered:${JSON.stringify([4217, session.accessKey!.account.toLowerCase(), address.toLowerCase()])}`
    // Each request of a Worker, or each replica, creates its own instance on the shared store.
    const create = () =>
      Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [backend({ store }), viem()],
        url: 'http://127.0.0.1:9',
      })
    const manager = (accounts: ReturnType<typeof create>) =>
      (accounts.viem({ session }).account as Account.AccessKeyAccount)
        .keyAuthorizationManager!

    // Viem removes the key authorization once the chain registered the access key, which marks it.
    await manager(create()).remove(registration)
    await expect.poll(() => store.getItem(name)).toBeDefined()
    const pending = await manager(create()).get(registration)

    expect(pending).toMatchInlineSnapshot(`undefined`)
  })

  describe('a first transfer of the whole limit', () => {
    /**
     * Sends `amount` with an access key of a limit of 1, and returns the outcome and the
     * transactions that the node received. The node fills each transaction, as a Tempo node does
     * for a transfer whose fee the limit lacks.
     */
    async function send(options: {
      amount: bigint
      /** Whether the fill, not the request, holds the key authorization. */
      attached?: boolean
      chain?: typeof tempo
      feeToken?: `0x${string}` | undefined
      filledChain?: `0x${string}`
      /** Whether the node answers the read of a token. Defaults to `true`. */
      metadata?: boolean
      /** The fee token of the fee manager, for a fill that names none and an access key of two limits. */
      preferred?: `0x${string}`
      registered?: boolean | undefined
      requested?: `0x${string}`
      sponsored?: boolean | undefined
      zero?: boolean
    }) {
      const { amount, feeToken, registered, sponsored = false } = options
      const other = '0x20c0000000000000000000000000000000000001' as const
      const token = '0x20c0000000000000000000000000000000000000' as const
      const session = Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          limits: [
            { limit: 1_000_000n, token },
            ...(feeToken ? [{ limit: 1_000_000n, token: feeToken }] : []),
            ...(options.preferred ? [{ limit: 1_000_000n, token: other }] : []),
          ],
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      })
      const sent: string[] = []
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [
          backend({ store: Store.memory() }),
          viem({
            chain: options.chain,
            transport: payTransport({
              authorization: options.attached
                ? session.accessKey!.keyAuthorization
                : undefined,
              feeToken,
              filledChain: options.filledChain,
              metadata: options.metadata,
              preferred: options.preferred,
              sent,
              sponsored,
            }),
          }),
        ],
        url: 'http://127.0.0.1:9',
      })
      const client = accounts.viem({ session })
      if (registered)
        await (
          client.account as Account.AccessKeyAccount
        ).keyAuthorizationManager!.remove({
          accessKey: KeyAuthorization.fromRpc(
            session.accessKey!.keyAuthorization,
          ).address,
          address: session.accessKey!.account,
          chainId: 4217,
        })

      const outcome = await Actions.token
        .transferSync(client, {
          amount,
          ...(options.requested && { feeToken: options.requested }),
          ...(options.zero && { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }),
          to: '0x0000000000000000000000000000000000000001',
          token,
        })
        .then(
          (result) => result.receipt.status,
          (error: BaseError) =>
            (
              error.walk((cause) =>
                /ChainMismatch|Exceeded|Reverted/.test((cause as Error).name),
              ) ?? error
            ).name,
        )
      return {
        outcome,
        sends: sent.filter((method) => method === 'eth_sendRawTransactionSync')
          .length,
      }
    }

    test('rejects with the spent limit before the send, since the limit also pays the fee', async () => {
      expect(await send({ amount: 1_000_000n })).toMatchInlineSnapshot(`
        {
          "outcome": "AccessKeySpendingLimitExceededError",
          "sends": 0,
        }
      `)
    })

    test('checks the key authorization that the fill attaches', async () => {
      const result = await send({
        amount: 1_000_000n,
        attached: true,
        registered: true,
      })
      expect(result.sends).toMatchInlineSnapshot(`0`)
    })

    test('reads the fee token of the account if several limits can pay the fee and no request names one', async () => {
      const sends: Record<string, number> = {}
      for (const [name, preferred] of [
        ['other', '0x20c0000000000000000000000000000000000001'],
        ['transferred', '0x20c0000000000000000000000000000000000000'],
        ['unset', '0x0000000000000000000000000000000000000000'],
      ] as const)
        sends[name] = (await send({ amount: 1_000_000n, preferred })).sends

      expect(sends).toMatchInlineSnapshot(`
        {
          "other": 1,
          "transferred": 0,
          "unset": 0,
        }
      `)
    })

    test('keeps the fee token of the account if the read of the transferred token fails', async () => {
      const sends: Record<string, number> = {}
      for (const [name, preferred] of [
        ['transferred', '0x20c0000000000000000000000000000000000000'],
        ['unset', '0x0000000000000000000000000000000000000000'],
      ] as const)
        sends[name] = (
          await send({ amount: 1_000_000n, metadata: false, preferred })
        ).sends

      expect(sends).toMatchInlineSnapshot(`
        {
          "transferred": 0,
          "unset": 1,
        }
      `)
    })

    test('uses the requested fee token instead of the unsigned fill token', async () => {
      const result = await send({
        amount: 1_000_000n,
        feeToken: '0x20c0000000000000000000000000000000000001',
        requested: '0x20c0000000000000000000000000000000000000',
      })
      expect(result.sends).toMatchInlineSnapshot(`0`)
    })

    test('keeps a zero fee cap despite positive fill defaults', async () => {
      const result = await send({ amount: 1_000_000n, zero: true })
      expect(result.sends).toMatchInlineSnapshot(`1`)
    })

    test('reports a chain mismatch before the spending limit', async () => {
      const result = await send({ amount: 1_000_000n, filledChain: '0xa5bf' })
      expect(result.outcome).toMatchInlineSnapshot(`"ChainMismatchError"`)
      expect(result.sends).toMatchInlineSnapshot(`0`)
    })

    test('uses the fee token of the final chain hook', async () => {
      const [prepare, phases] = tempo.prepareTransactionRequest
      const result = await send({
        amount: 1_000_000n,
        chain: {
          ...tempo,
          prepareTransactionRequest: [
            async (request, args) => {
              const prepared = await prepare(request, args)
              if (!prepared || args.phase !== 'afterFillParameters')
                return prepared
              return {
                ...prepared,
                feeToken: '0x20c0000000000000000000000000000000000001',
              }
            },
            phases,
          ],
        },
      })
      expect(result.sends).toMatchInlineSnapshot(`1`)
    })

    test('sends an amount below the limit, whose fee the limit can hold', async () => {
      const { sends } = await send({ amount: 999_999n })

      expect(sends).toMatchInlineSnapshot(`1`)
    })

    test('sends the whole limit when a fee payer or another token pays the fee', async () => {
      expect(await send({ amount: 1_000_000n, sponsored: true }))
        .toMatchInlineSnapshot(`
        {
          "outcome": "success",
          "sends": 1,
        }
      `)
      expect(
        await send({
          amount: 1_000_000n,
          feeToken: '0x20c0000000000000000000000000000000000001',
        }),
      ).toMatchInlineSnapshot(`
        {
          "outcome": "success",
          "sends": 1,
        }
      `)
    })

    test('sends the whole limit of an access key that the chain holds, whose limit an update can raise', async () => {
      const { sends } = await send({ amount: 1_000_000n, registered: true })

      expect(sends).toMatchInlineSnapshot(`1`)
    })
  })

  test('keeps the registration mark of an access key after a payment above the balance, so the next fill attaches no key authorization', async () => {
    const store = Store.memory()
    const token = Tokens.ousd(4217).address
    const fills: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({ store }),
        viem({
          // The chain runs the transfer, which reverts for the account's balance.
          transport: custom(
            {
              request(args) {
                if (args.method === 'eth_chainId')
                  return Promise.resolve('0x1079')
                if (args.method === 'eth_fillTransaction') {
                  const [request] = args.params as [
                    { keyAuthorization?: unknown },
                  ]
                  fills.push(
                    request.keyAuthorization ? 'authorization' : 'none',
                  )
                }
                return Promise.reject(
                  Object.assign(
                    new Error(
                      'execution reverted: TIP20 token error: InsufficientBalance(InsufficientBalance { available: 0, required: 1000000 })',
                    ),
                    {
                      code: 3,
                      data: encodeErrorResult({
                        abi: Abis.tip20,
                        args: [0n, 1_000_000n, token],
                        errorName: 'InsufficientBalance',
                      }),
                    },
                  ),
                )
              },
            },
            { retryCount: 0 },
          ),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [{ limit: 100_000_000n, token }],
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const address = KeyAuthorization.fromRpc(
      session.accessKey!.keyAuthorization,
    ).address
    const name = `tempo-id:registered:${JSON.stringify([4217, session.accessKey!.account.toLowerCase(), address.toLowerCase()])}`
    // An earlier transaction registered the access key.
    await (
      accounts.viem({ session }).account as Account.AccessKeyAccount
    ).keyAuthorizationManager!.remove({
      accessKey: address,
      address: session.accessKey!.account,
      chainId: 4217,
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()
    const payment = {
      amount: '1',
      session,
      to: '0x000000000000000000000000000000000000dEaD',
      token: 'ousd',
    } as const

    await accounts.pay(payment).catch(() => {})
    await accounts.pay(payment).catch(() => {})

    expect({
      fills,
      marked: (await store.getItem(name)) !== undefined,
    }).toMatchInlineSnapshot(`
      {
        "fills": [
          "none",
          "none",
        ],
        "marked": true,
      }
    `)
  })

  test('keeps the cause of a payment that the chain reverts, such as a transfer policy, if the balance is low too', async () => {
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({ store: Store.memory() }),
        viem({
          transport: payTransport({
            balance: 1n,
            revert: 'error PolicyForbids()',
            sent: [],
            sponsored: false,
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [{ limit: 100_000_000n, token: Tokens.ousd(4217).address }],
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x000000000000000000000000000000000000dEaD',
        token: 'ousd',
      })
      .catch((error: BaseError) => error)

    expect(
      TempoViem.ExecutionError.from(error as Error).errorName,
    ).toMatchInlineSnapshot(`"PolicyForbids"`)
  })

  test('rejects a payment that the chain reverts for a low balance with the balance, such as one of the whole balance, whose fee leaves less', async () => {
    const blocks: unknown[] = []
    const sent: string[] = []
    const token = Tokens.ousd(4217).address
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({ store: Store.memory() }),
        viem({
          transport: payTransport({
            balance: 999_884n,
            blocks,
            sent,
            sponsored: false,
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [{ limit: 100_000_000n, token }],
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x000000000000000000000000000000000000dEaD',
        token: 'ousd',
      })
      .catch((error: BaseError) => error)

    const decoded = TempoViem.ExecutionError.from(error as Error)
    expect({
      args: 'args' in decoded ? decoded.args : undefined,
      // The block of the receipt, so a later transfer changes no cause.
      blocks,
      cause: ((error as BaseError).cause as BaseError).name,
      errorName: decoded.errorName,
      message: (error as BaseError).shortMessage,
      name: (error as BaseError).name,
      sent,
    }).toMatchInlineSnapshot(`
      {
        "args": [
          999884n,
          1000000n,
          "0x20c0000000000000000000006a37DA5C996874BE",
        ],
        "blocks": [
          "0x1",
        ],
        "cause": "ContractFunctionExecutionError",
        "errorName": "InsufficientBalance",
        "message": "Insufficient balance of token "0x20c0000000000000000000006a37DA5C996874BE".",
        "name": "TokenInsufficientBalanceError",
        "sent": [
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
          "eth_call",
          "eth_call",
          "eth_call",
          "eth_call",
        ],
      }
    `)
  })

  test('keeps the revert of a payment whose cause only its own block holds, such as a new transfer policy, if the balance is low after the block', async () => {
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        backend({ store: Store.memory() }),
        viem({
          transport: payTransport({
            balance: 1n,
            revertAfter: 'error PolicyForbids()',
            sent: [],
            sponsored: false,
          }),
        }),
      ],
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [{ limit: 100_000_000n, token: Tokens.ousd(4217).address }],
        owner: Secp256k1.randomPrivateKey(),
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x000000000000000000000000000000000000dEaD',
        token: 'ousd',
      })
      .catch((error: BaseError) => error)

    expect((error as BaseError).name).toMatchInlineSnapshot(
      `"ContractFunctionExecutionError"`,
    )
  })

  test('attaches the key authorization again after a refused fill whose transaction the node then refuses at the send, because the chain does not hold the access key', async () => {
    const store = Store.memory()
    const log: string[] = []
    const session = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      accessKey: createAccessKey({
        chainId: 4217,
        owner: Secp256k1.randomPrivateKey(),
      }),
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const address = KeyAuthorization.fromRpc(
      session.accessKey!.keyAuthorization,
    ).address
    const name = `tempo-id:registered:${JSON.stringify([4217, session.accessKey!.account.toLowerCase(), address.toLowerCase()])}`
    // The chain holds no access key, such as after a reset of a local chain.
    const respond = (args: { method: string; params?: unknown }) => {
      if (args.method === 'eth_chainId') return '0x1079'
      // The read of the access key before the authorization attaches finds none.
      if (args.method === 'eth_call') return `0x${'00'.repeat(32 * 5)}`
      log.push(args.method)
      // A relay route can refuse a fill for a low balance before the node checks the access key.
      if (args.method === 'eth_fillTransaction')
        throw Object.assign(new Error('InsufficientBalance'), { code: -32003 })
      const [signed] = args.params as [TxEnvelopeTempo.Serialized]
      const { keyAuthorization } = TxEnvelopeTempo.deserialize(signed)
      log.push(keyAuthorization ? 'authorization' : 'none')
      if (!keyAuthorization)
        throw Object.assign(
          new Error('Account keychain error: KeyNotFound(KeyNotFound)'),
          { code: -32003 },
        )
      return {
        blockHash: `0x${'22'.repeat(32)}`,
        blockNumber: '0x1',
        contractAddress: null,
        cumulativeGasUsed: '0x5208',
        effectiveGasPrice: '0x1',
        from: '0x0000000000000000000000000000000000000002',
        gasUsed: '0x5208',
        logs: [],
        logsBloom: `0x${'00'.repeat(256)}`,
        status: '0x1',
        to: '0x00000000000000000000000000000000000000aa',
        transactionHash: `0x${'11'.repeat(32)}`,
        transactionIndex: '0x0',
        type: '0x76',
      }
    }
    // Each request of a Worker creates its own instance on the shared store.
    const create = () =>
      Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [
          backend({ store }),
          viem({
            transport: custom(
              {
                request: (args) => Promise.resolve().then(() => respond(args)),
              },
              { retryCount: 0 },
            ),
          }),
        ],
        url: 'http://127.0.0.1:9',
      })
    // An earlier transaction registered the access key.
    await (
      create().viem({ session }).account as Account.AccessKeyAccount
    ).keyAuthorizationManager!.remove({
      accessKey: address,
      address: session.accessKey!.account,
      chainId: 4217,
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()
    const client = create().viem({ session })
    // The transaction holds its gas and fees, so Viem sends it without an estimate.
    const filled = {
      ...transaction,
      gas: 100_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1n,
      nonce: 7,
      nonceKey: 0n,
    } as const

    const refused = await client.sendTransactionSync(filled).then(
      () => 'fulfilled',
      () => 'rejected',
    )
    const marked = (await store.getItem(name)) !== undefined
    const { status } = await client.sendTransactionSync(filled)

    expect({ log, marked, refused, status }).toMatchInlineSnapshot(`
      {
        "log": [
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
          "none",
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
          "authorization",
        ],
        "marked": false,
        "refused": "rejected",
        "status": "success",
      }
    `)
  })

  test("reads and writes the registration mark of a fixed session's access key in the store of `backend({ store })` also when the instance has a `store`, so a new backend instance attaches no key authorization", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const session = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      accessKey: createAccessKey({ chainId: 4217, owner }),
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const address = KeyAuthorization.fromRpc(
      session.accessKey!.keyAuthorization,
    ).address
    const registration = {
      accessKey: address,
      address: session.accessKey!.account,
      chainId: 4217,
    }
    // Each isolate of a Worker, or each replica, creates its own instance, with a store of its own
    // process, on the shared store of the backend.
    const create = () =>
      Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [backend({ store }), viem()],
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })
    const manager = (accounts: ReturnType<typeof create>) =>
      (accounts.viem({ session }).account as Account.AccessKeyAccount)
        .keyAuthorizationManager!

    // Viem removes the key authorization once the chain registered the access key, which marks it.
    await manager(create()).remove(registration)
    const name = `tempo-id:registered:${JSON.stringify([4217, session.accessKey!.account.toLowerCase(), address.toLowerCase()])}`
    await expect.poll(() => store.getItem(name)).toBeDefined()
    const pending = await manager(create()).get(registration)

    expect(pending).toMatchInlineSnapshot(`undefined`)
  })

  test("keeps the registration mark of a fixed session's access key when its fill fails before the node answers, such as at a refusal of the relay route", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const session = Session.from({
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      accessKey: createAccessKey({ chainId: 4217, owner }),
      user: { email: 'user@example.com', id: 'user_1' },
    })
    const address = KeyAuthorization.fromRpc(
      session.accessKey!.keyAuthorization,
    ).address
    const name = `tempo-id:registered:${JSON.stringify([4217, session.accessKey!.account.toLowerCase(), address.toLowerCase()])}`
    // A route before the node refuses each request, as the relay route refuses a caller without a
    // valid access token.
    const route = Http.createServer((_, response) => {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: {
            code: -32002,
            data: { reason: 'invalid_token' },
            message: 'Invalid access token.',
          },
          id: null,
          jsonrpc: '2.0',
        }),
      )
    })
    await new Promise<void>((resolve) => route.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      route.close()
    })
    const { port } = route.address() as { port: number }
    // Each request of a Worker creates its own instance on the shared store.
    const create = () =>
      Accounts.create({
        chain: 4217,
        clientId: 'https://app.example.com',
        plugins: [
          backend({ store }),
          viem({
            transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }),
          }),
        ],
        url: 'http://127.0.0.1:9',
      })
    // Viem removes the key authorization once the chain registered the access key, which marks it.
    await (
      create().viem({ session }).account as Account.AccessKeyAccount
    ).keyAuthorizationManager!.remove({
      accessKey: address,
      address: session.accessKey!.account,
      chainId: 4217,
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()

    const error = await Actions.token
      .transferSync(create().viem({ session }), {
        amount: 1n,
        to: '0x0000000000000000000000000000000000000001',
        token: Addresses.ousd,
      })
      .catch((error: Error) => error.name)
    const marked = (await store.getItem(name)) !== undefined

    expect({ error, marked }).toMatchInlineSnapshot(`
      {
        "error": "ContractFunctionExecutionError",
        "marked": true,
      }
    `)
  })

  test("deletes the registration mark of a fixed session's access key only at a refusal that names an access key the chain does not hold", async () => {
    const missing = 'Account keychain error: KeyNotFound(KeyNotFound)'
    // The answer of the route to each fill, and to each other request that follows it.
    const answers = {
      'code -1': { error: { code: -1, message: missing } },
      'error status': {
        error: { code: -32003, message: missing, status: 503 },
      },
      'estimate after a refused fill': {
        error: { code: -32003, message: missing },
        fill: { code: -32002, message: 'Invalid access token.' },
        status: 401,
      },
      'internal error': { error: { code: -32603, message: 'Internal error' } },
      'lost service': {
        error: { code: -32000, message: 'Unavailable' },
        status: 503,
      },
      'missing access key': { error: { code: -32003, message: missing } },
      'missing access key with HTTP 502': {
        error: { code: -32003, message: missing },
        status: 502,
      },
    } as Record<
      string,
      {
        error: { code: number; message: string; status?: number }
        fill?: { code: number; message: string }
        status?: number
      }
    >
    const marked: Record<string, boolean> = {}
    for (const [label, answer] of Object.entries(answers)) {
      const store = Store.memory()
      const session = Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        accessKey: createAccessKey({
          chainId: 4217,
          owner: Secp256k1.randomPrivateKey(),
        }),
        user: { email: 'user@example.com', id: 'user_1' },
      })
      const address = KeyAuthorization.fromRpc(
        session.accessKey!.keyAuthorization,
      ).address
      const name = `tempo-id:registered:${JSON.stringify([4217, session.accessKey!.account.toLowerCase(), address.toLowerCase()])}`
      const route = Http.createServer((request, response) => {
        let body = ''
        request.on('data', (chunk) => (body += chunk))
        request.on('end', () => {
          const { id, method } = JSON.parse(body) as {
            id: number
            method: string
          }
          const results: Record<string, unknown> = {
            eth_chainId: '0x1079',
            eth_getTransactionCount: '0x0',
            eth_maxPriorityFeePerGas: '0x1',
            eth_getBlockByNumber: {
              baseFeePerGas: '0x1',
              number: '0x1',
              timestamp: '0x1',
              transactions: [],
            },
          }
          const refused = answer.fill && method !== 'eth_fillTransaction'
          response.writeHead(
            refused || results[method] ? 200 : (answer.status ?? 200),
            { 'content-type': 'application/json' },
          )
          response.end(
            JSON.stringify({
              id,
              jsonrpc: '2.0',
              ...(results[method]
                ? { result: results[method] }
                : {
                    error: refused
                      ? answer.error
                      : (answer.fill ?? answer.error),
                  }),
            }),
          )
        })
      })
      await new Promise<void>((resolve) =>
        route.listen(0, '127.0.0.1', resolve),
      )
      onTestFinished(() => {
        route.close()
      })
      const { port } = route.address() as { port: number }
      // Each request of a Worker creates its own instance on the shared store.
      const create = () =>
        Accounts.create({
          chain: 4217,
          clientId: 'https://app.example.com',
          plugins: [
            backend({ store }),
            viem({
              transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }),
            }),
          ],
          url: 'http://127.0.0.1:9',
        })
      // Viem removes the key authorization once the chain registered the access key, which marks it.
      await (
        create().viem({ session }).account as Account.AccessKeyAccount
      ).keyAuthorizationManager!.remove({
        accessKey: address,
        address: session.accessKey!.account,
        chainId: 4217,
      })
      await expect.poll(() => store.getItem(name)).toBeDefined()

      await Actions.token
        .transferSync(create().viem({ session }), {
          amount: 1n,
          to: '0x0000000000000000000000000000000000000001',
          token: Addresses.ousd,
        })
        .catch(() => {})
      marked[label] = (await store.getItem(name)) !== undefined
    }

    expect(marked).toMatchInlineSnapshot(`
      {
        "code -1": false,
        "error status": false,
        "estimate after a refused fill": false,
        "internal error": true,
        "lost service": true,
        "missing access key": false,
        "missing access key with HTTP 502": false,
      }
    `)
  })

  test('deletes the registration mark at a sign-out after a write of it that the store holds in flight', async () => {
    const memory = Store.memory()
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const written: Promise<void>[] = []
    // A remote store, such as Redis, can answer a write after a later deletion of the same entry.
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => memory.removeItem(key),
      setItem(key, value, options) {
        const write = key.startsWith('tempo-id:registered:')
          ? gate.then(() => memory.setItem(key, value, options))
          : memory.setItem(key, value, options)
        written.push(write)
        return write
      },
    })
    const owner = Secp256k1.randomPrivateKey()
    const accessKey = createAccessKey({ chainId: 4217, owner })
    const address = KeyAuthorization.fromRpc(accessKey.keyAuthorization).address
    const name = `tempo-id:registered:${JSON.stringify([4217, accessKey.account.toLowerCase(), address.toLowerCase()])}`
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const { keyAuthorizationManager } = accounts.viem
      .account as Account.AccessKeyAccount
    await keyAuthorizationManager!.remove({
      accessKey: address,
      address: accessKey.account,
      chainId: 4217,
    })
    await accounts.signOut()

    release()
    await Promise.all(written)

    await expect.poll(() => memory.getItem(name)).toBeUndefined()
  })

  test('passes background registration mark writes and sign-out deletions to keySet.defer', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const accessKey = createAccessKey({ chainId: 4217, owner })
    const address = KeyAuthorization.fromRpc(accessKey.keyAuthorization).address
    const name = `tempo-id:registered:${JSON.stringify([4217, accessKey.account.toLowerCase(), address.toLowerCase()])}`
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
    const deferred: Promise<unknown>[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      keySet: {
        defer(promise) {
          deferred.push(promise)
        },
      },
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const { keyAuthorizationManager } = accounts.viem
      .account as Account.AccessKeyAccount

    await keyAuthorizationManager!.remove({
      accessKey: address,
      address: accessKey.account,
      chainId: 4217,
    })
    const countAfterMark = deferred.length
    await Promise.all(deferred)
    const storedAfterMark = Boolean(await store.getItem(name))

    await accounts.signOut()
    const countAfterSignOut = deferred.length
    await Promise.all(deferred)
    const storedAfterSignOut = Boolean(await store.getItem(name))

    expect({
      countAfterMark,
      countAfterSignOut,
      storedAfterMark,
      storedAfterSignOut,
    }).toMatchInlineSnapshot(`
      {
        "countAfterMark": 1,
        "countAfterSignOut": 2,
        "storedAfterMark": true,
        "storedAfterSignOut": false,
      }
    `)
  })

  test('ignores a synchronous throw from keySet.defer while writing or deleting a registration mark', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const accessKey = createAccessKey({ chainId: 4217, owner })
    const address = KeyAuthorization.fromRpc(accessKey.keyAuthorization).address
    const name = `tempo-id:registered:${JSON.stringify([4217, accessKey.account.toLowerCase(), address.toLowerCase()])}`
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
      chain: 4217,
      clientId: 'https://app.example.com',
      keySet: {
        defer() {
          throw new Error('outside request scope')
        },
      },
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const { keyAuthorizationManager } = accounts.viem
      .account as Account.AccessKeyAccount

    await keyAuthorizationManager!.remove({
      accessKey: address,
      address: accessKey.account,
      chainId: 4217,
    })
    await expect.poll(() => store.getItem(name)).toBeDefined()

    await accounts.signOut()
    await expect.poll(() => store.getItem(name)).toBeUndefined()
  })

  test("drops the registration mark of a saved session's access key that expired before the instance started", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const accessKey = createAccessKey({ chainId: 4217, expiry: -60, owner })
    const address = KeyAuthorization.fromRpc(accessKey.keyAuthorization).address
    const name = `tempo-id:registered:${JSON.stringify([4217, accessKey.account.toLowerCase(), address.toLowerCase()])}`
    await store.setItem(name, { expiresAt: Date.now() - 60_000 })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })

    await accounts.session.get()

    await expect.poll(() => store.getItem(name)).toBeUndefined()
  })

  test("types `calls` on `sendTransaction`, and signs them as one transaction of the session's access key", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({ chainId: 4217, owner }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // `tsc` checks the batch against `sendTransaction`, whose send reads the access key from a node.
    const batch = {
      calls: [
        { data: '0x01', to: '0x0000000000000000000000000000000000000001' },
        { data: '0x02', to: '0x0000000000000000000000000000000000000002' },
      ],
      gas: 100_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      nonce: 0,
    } satisfies Parameters<typeof accounts.sendTransaction>[0]
    // A transaction whose fields are all given fills nothing, so the signature sends no request.
    const signed = await accounts.viem.account.signTransaction({
      ...batch,
      chainId: 4217,
      type: 'tempo',
    } as never)

    expect(
      TxEnvelopeTempo.deserialize(signed as TxEnvelopeTempo.Serialized).calls,
    ).toMatchInlineSnapshot(`
        [
          {
            "data": "0x01",
            "to": "0x0000000000000000000000000000000000000001",
          },
          {
            "data": "0x02",
            "to": "0x0000000000000000000000000000000000000002",
          },
        ]
      `)
  })

  test("signs a transaction of a guest session outside a page as the guest account, with the key pair's P256 envelope", async () => {
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'cli:guest-example',
      guest: true,
      plugins: [
        viem(),
        // Starts the guest session, as a sign-in that selects "Continue as guest" does.
        Plugin.from({
          actions: (context) => ({
            guest: () =>
              SignIn.guest(context, { change: context.session.change() }),
          }),
          id: 'pick',
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = await accounts.pick.guest()

    // A transaction whose fields are all given fills nothing, so the signature sends no request.
    const signed = await accounts.viem.account.signTransaction({
      calls: [
        { data: '0x01', to: '0x0000000000000000000000000000000000000001' },
      ],
      chainId: 4217,
      gas: 100_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      nonce: 0,
      type: 'tempo',
    } as never)
    const envelope = TxEnvelopeTempo.deserialize(
      signed as TxEnvelopeTempo.Serialized,
    )

    expect([
      accounts.viem.account.address === session.address,
      envelope.signature?.type,
    ]).toMatchInlineSnapshot(`
      [
        true,
        "p256",
      ]
    `)
  })

  test("sends a payment of `pay` with the session's access key to the node, and opens no payment page", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            accessKey: createAccessKey({ chainId: 4217, owner }),
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts
      .pay({
        amount: '5',
        memo: 'order-123',
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    // Outside a page, the payment page rejects with `PageRequiredError`, so the node's failure
    // shows that the access key sent the payment.
    expect({ name: error?.name, sent }).toMatchInlineSnapshot(`
      {
        "name": "ContractFunctionExecutionError",
        "sent": [
          "eth_fillTransaction",
          "eth_call",
        ],
      }
    `)
  })

  test("sends a payment of `pay` with a fixed session's access key on an instance without a session", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    // A backend's instance, which holds no session of its own.
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({ chainId: 4217, owner }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '5',
        session,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    // The node's failure shows that the fixed session's access key sent the payment.
    expect({ name: error?.name, sent }).toMatchInlineSnapshot(`
      {
        "name": "ContractFunctionExecutionError",
        "sent": [
          "eth_fillTransaction",
          "eth_call",
        ],
      }
    `)
  })

  test("throws PageRequiredError for a payment of a fixed session's whole limit, whose fee the limit pays through the chain's own RPC, before any request", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    // The fee spends the same limit, so the chain would revert the transfer and charge its fee.
    expect(error?.name).toMatchInlineSnapshot(
      `"Actions.account.PageRequiredError"`,
    )
  })

  test("sends a payment of a fixed session's whole limit through a `transport`, which can sponsor the fee", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // A sponsor relay can pay the fee. Nothing listens at the URL, so the transport records each request.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect({ name: error?.name, sent }).toMatchInlineSnapshot(`
      {
        "name": "ContractFunctionExecutionError",
        "sent": [
          "eth_fillTransaction",
          "eth_call",
        ],
      }
    `)
  })

  test("throws PageRequiredError for a payment of a fixed session's whole limit through a `transport` whose fill no fee payer signs, and sends no transaction", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem({ transport: payTransport({ sent, sponsored: false }) })],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const error = await accounts
      .pay({
        amount: '1',
        session,
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    // The chain's own RPC fills the transaction, so the fee would spend the same limit, and the
    // chain would revert the transfer and charge its fee.
    expect({ name: error?.name, sent }).toMatchInlineSnapshot(`
      {
        "name": "Actions.account.PageRequiredError",
        "sent": [
          "eth_fillTransaction",
        ],
      }
    `)
  })

  test("sends a payment of a fixed session's whole limit through a `transport` whose fill charges the fee in another token", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          transport: payTransport({
            feeToken: '0x20c0000000000000000000000000000000000001',
            sent,
            sponsored: false,
          }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const result = await accounts.pay({
      amount: '1',
      session,
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    })

    // The fee spends none of the transfer's limit, so the payment sends after one fill.
    expect({ sent, transaction: result.transaction }).toMatchInlineSnapshot(`
      {
        "sent": [
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
        ],
        "transaction": "0x1111111111111111111111111111111111111111111111111111111111111111",
      }
    `)
  })

  test("sends a payment with React Native's AbortSignal, which has no `throwIfAborted` or `reason`, and rejects with an AbortError once it aborts", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem({ transport: payTransport({ sent, sponsored: true }) })],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })
    // React Native installs this polyfill as its global `AbortController`.
    const signal = () =>
      new NativeAbortController() as unknown as globalThis.AbortController
    const [live, before] = [signal(), signal()]
    before.abort()
    const payment = {
      amount: '1',
      session,
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    } as const

    const results = [
      await accounts.pay({ ...payment, signal: live.signal }).then(
        (result) => result.transaction,
        (error: Error) => `${error.name}: ${error.message}`,
      ),
      await accounts.pay({ ...payment, signal: before.signal }).then(
        (result) => result.transaction,
        (error: Error) => `${error.name}: ${error.message}`,
      ),
    ]

    expect({ results, sent }).toMatchInlineSnapshot(`
      {
        "results": [
          "0x1111111111111111111111111111111111111111111111111111111111111111",
          "AbortError: The operation was aborted.",
        ],
        "sent": [
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
          "feePayerSignature",
        ],
      }
    `)
  })

  test('pay signs and sends no transfer once its signal aborts before the send, for each session and fee payer, and the next payment sends at once', async () => {
    const token = '0x20c0000000000000000000000000000000000000'

    /** Pays with a signal that aborts `at` a step, then pays again. */
    async function pay(options: {
      amount?: string | undefined
      at: 'eth_fillTransaction' | 'eth_sendRawTransactionSync' | 'signature'
      instance?: boolean | undefined
      sponsored: boolean
    }) {
      const { amount = '1', at, instance = false, sponsored } = options
      const controller = new AbortController()
      const cancel = () =>
        controller.abort(new Error('The app cancelled the payment.'))
      const sent: string[] = []
      let signs = false
      const session = Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          limits: [{ limit: 2_000_000n, token }],
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      })
      const store = Store.memory()
      if (instance)
        await store.setItem(
          'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",4217]',
          { state: { session }, version: 0 },
        )
      const node = payTransport({
        feeToken: sponsored
          ? undefined
          : '0x20c0000000000000000000000000000000000001',
        sent,
        sponsored,
      })({ retryCount: 0 })
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'tempo-example-mobile',
        plugins: [
          viem({
            chain: defineChain({
              ...tempo,
              serializers: {
                ...tempo.serializers,
                // Viem calls it with the signed transaction, just before the send.
                transactionEnvelope: (parameters) => {
                  signs = true
                  if (at === 'signature') cancel()
                  return tempo.serializers.transactionEnvelope(
                    parameters as never,
                  )
                },
              },
            }),
            transport: custom({
              request(args) {
                if (args.method === at) cancel()
                return node.request(args)
              },
            }),
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
      if (instance) await accounts.session.get()
      const payment = {
        amount,
        ...(instance ? {} : { session }),
        to: '0x0000000000000000000000000000000000000001',
        token,
      } as const
      const outcome = (promise: Promise<{ transaction: string }>) =>
        promise.then(
          () => 'sent',
          (error: unknown) => String(error),
        )

      const first = await outcome(
        accounts.pay({ ...payment, signal: controller.signal }),
      )
      const methods = sent.splice(0)
      const signed = signs
      const started = performance.now()
      const second = await outcome(accounts.pay(payment))
      return {
        first,
        methods: methods.join(', '),
        // A hold of the first payment's transaction would keep the second one waiting for a second.
        second: performance.now() - started < 900 ? second : 'waited',
        signed,
      }
    }

    expect({
      'fixed session': await pay({
        at: 'eth_fillTransaction',
        sponsored: false,
      }),
      'fixed session, fee payer': await pay({
        at: 'eth_fillTransaction',
        sponsored: true,
      }),
      'fixed session, fee payer, at the send': await pay({
        at: 'eth_sendRawTransactionSync',
        sponsored: true,
      }),
      'fixed session, fee payer, at the signature': await pay({
        at: 'signature',
        sponsored: true,
      }),
      'fixed session, fee payer, whole limit': await pay({
        amount: '2',
        at: 'eth_fillTransaction',
        sponsored: true,
      }),
      'instance session': await pay({
        at: 'eth_fillTransaction',
        instance: true,
        sponsored: false,
      }),
      'instance session, fee payer': await pay({
        at: 'eth_fillTransaction',
        instance: true,
        sponsored: true,
      }),
      'instance session, fee payer, at the signature': await pay({
        at: 'signature',
        instance: true,
        sponsored: true,
      }),
    }).toMatchInlineSnapshot(`
      {
        "fixed session": {
          "first": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "second": "sent",
          "signed": false,
        },
        "fixed session, fee payer": {
          "first": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "second": "sent",
          "signed": false,
        },
        "fixed session, fee payer, at the send": {
          "first": "sent",
          "methods": "eth_fillTransaction, eth_sendRawTransactionSync, feePayerSignature",
          "second": "sent",
          "signed": true,
        },
        "fixed session, fee payer, at the signature": {
          "first": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "second": "sent",
          "signed": true,
        },
        "fixed session, fee payer, whole limit": {
          "first": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "second": "sent",
          "signed": false,
        },
        "instance session": {
          "first": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "second": "sent",
          "signed": false,
        },
        "instance session, fee payer": {
          "first": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "second": "sent",
          "signed": false,
        },
        "instance session, fee payer, at the signature": {
          "first": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "second": "sent",
          "signed": true,
        },
      }
    `)
  })

  test.each([
    { fill: 'answers', refused: 'eth_fillTransaction' },
    { fill: 'refuses', refused: 'eth_fillTransaction' },
    { fill: 'refuses', refused: 'eth_sendRawTransactionSync' },
  ] as const)(
    'pay sends no transfer, and rejects with the reason of its signal, once it aborts during the fill that follows a retry of a spent limit: %j',
    async (options) => {
      const token = '0x20c0000000000000000000000000000000000000'
      const url = 'http://127.0.0.1:9'
      const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
      onTestFinished(() =>
        Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
      )
      const path = Path.join(directory, 'store.json')
      const owner = Secp256k1.randomPrivateKey()
      /** Saves a session of a new access key with `limit`, as another process on the store does. */
      const save = async (limit: bigint) => {
        const accessKey = createAccessKey({
          chainId: 4217,
          limits: [{ limit, token }],
          owner,
        })
        const session = Session.from({
          accessKey,
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        })
        await File.create(path).setItem(
          `tempo-id:session:${JSON.stringify([url, 'cli:acme-example', 4217])}`,
          { state: { session }, version: 0 },
        )
        return accessKey.keyAuthorization.keyId.toLowerCase().slice(2)
      }
      const spent = await save(5_000_000n)
      const controller = new AbortController()
      const sent: string[] = []
      const node = payTransport({ sent, sponsored: true })({ retryCount: 0 })
      // The instances of one process hear each other through `connect`, and two processes do not.
      const { connect: _, ...store } = File.create(path)
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'cli:acme-example',
        plugins: [
          device({ onCode: () => {} }),
          viem({
            transport: custom(
              {
                request(args) {
                  // The node refuses the first access key for its spent limit.
                  const first = JSON.stringify(args.params)
                    .toLowerCase()
                    .includes(spent)
                  const filled = !first && args.method === 'eth_fillTransaction'
                  if (filled)
                    controller.abort(
                      new Error('The app cancelled the payment.'),
                    )
                  if (
                    (first && args.method === options.refused) ||
                    (filled && options.fill === 'refuses')
                  )
                    return Promise.reject(
                      Object.assign(
                        new Error('execution reverted: SpendingLimitExceeded'),
                        { code: 3, data: '0x8a9e71ea' },
                      ),
                    )
                  return node.request(args)
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store: Store.from(store),
        url,
      })
      await accounts.session.get()
      await save(50_000_000n)

      const error = await accounts
        .pay({
          amount: '6',
          signal: controller.signal,
          to: '0x0000000000000000000000000000000000000001',
          token,
        })
        .catch((error: unknown) => error)

      expect({
        aborted: controller.signal.aborted,
        error,
        sent: sent.includes('eth_sendRawTransactionSync'),
      }).toMatchInlineSnapshot(`
      {
        "aborted": true,
        "error": [Error: The app cancelled the payment.],
        "sent": false,
      }
    `)
    },
  )

  test('pay rejects with the reason of its signal once a fill fails after the abort, and with the error of a send that fails after it', async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const failures = {
      connection: () => new Error('The connection closed.'),
      limit: () =>
        Object.assign(new Error('execution reverted: SpendingLimitExceeded'), {
          code: 3,
          data: '0x8a9e71ea',
        }),
      revoked: () =>
        Object.assign(
          new Error(
            'keychain precompile error: Account keychain error: KeyAlreadyRevoked(KeyAlreadyRevoked)',
          ),
          { code: -32003 },
        ),
    }

    /** Pays with a signal that aborts as the node fails `method`. Returns the rejection. */
    async function pay(
      failure: keyof typeof failures,
      options: {
        instance?: boolean | undefined
        method: 'eth_fillTransaction' | 'eth_sendRawTransactionSync'
      },
    ) {
      const { instance = false, method } = options
      const controller = new AbortController()
      const session = Session.from({
        accessKey: createAccessKey({
          chainId: 4217,
          limits: [{ limit: 100_000_000n, token }],
          owner: Secp256k1.randomPrivateKey(),
        }),
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        user: { email: 'user@example.com', id: 'user_1' },
      })
      const store = Store.memory()
      if (instance)
        await store.setItem(
          'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",4217]',
          { state: { session }, version: 0 },
        )
      const node = payTransport({ sent: [], sponsored: true })({
        retryCount: 0,
      })
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'tempo-example-mobile',
        plugins: [
          viem({
            transport: custom(
              {
                request(args) {
                  if (args.method !== method) return node.request(args)
                  controller.abort(new Error('The app cancelled the payment.'))
                  return Promise.reject(failures[failure]())
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
      if (instance) await accounts.session.get()

      return await accounts
        .pay({
          amount: '1',
          ...(instance ? {} : { session }),
          signal: controller.signal,
          to: '0x0000000000000000000000000000000000000001',
          token,
        })
        .then(
          () => 'sent',
          (error: Error) => `${error.name}: ${error.message.split('\n')[0]}`,
        )
    }

    const fill = { method: 'eth_fillTransaction' } as const
    const send = { method: 'eth_sendRawTransactionSync' } as const
    expect({
      'fill, connection': await pay('connection', fill),
      'fill, limit': await pay('limit', fill),
      'fill, revoked': await pay('revoked', fill),
      'fill, revoked, instance session': await pay('revoked', {
        ...fill,
        instance: true,
      }),
      'send, connection': await pay('connection', send),
      'send, revoked': await pay('revoked', send),
    }).toMatchInlineSnapshot(`
      {
        "fill, connection": "Error: The app cancelled the payment.",
        "fill, limit": "Error: The app cancelled the payment.",
        "fill, revoked": "Error: The app cancelled the payment.",
        "fill, revoked, instance session": "Error: The app cancelled the payment.",
        "send, connection": "ContractFunctionExecutionError: An unknown RPC error occurred.",
        "send, revoked": "Accounts.AccessKeyRequiredError: The call needs an access key, but the client's account holds no live access key on the chain. Sign in with an access key on the chain.",
      }
    `)
  })

  test('pay sends the node no request after a failed fill once its signal aborts, and the next payment sends at once', async () => {
    const token = '0x20c0000000000000000000000000000000000000'
    const connection = () => new Error('The connection closed.')
    const missing = () =>
      Object.assign(
        new Error('Account keychain error: KeyNotFound(KeyNotFound)'),
        { code: -32003 },
      )

    /**
     * Registers the access key with a payment, then pays with fills that fail with `failures`, and a
     * signal that aborts during the last one. Then pays again.
     */
    async function pay(failures: readonly (() => Error)[]) {
      const controller = new AbortController()
      const methods: string[] = []
      let failing: readonly (() => Error)[] = []
      const node = payTransport({ sent: methods, sponsored: true })({
        retryCount: 0,
      })
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'tempo-example-mobile',
        plugins: [
          viem({
            transport: custom(
              {
                request(args) {
                  const [failure, ...rest] = failing
                  if (args.method !== 'eth_fillTransaction' || !failure)
                    return node.request(args)
                  methods.push(args.method)
                  failing = rest
                  if (rest.length === 0)
                    controller.abort(
                      new Error('The app cancelled the payment.'),
                    )
                  return Promise.reject(failure())
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })
      const payment = {
        amount: '1',
        session: Session.from({
          accessKey: createAccessKey({
            chainId: 4217,
            limits: [{ limit: 100_000_000n, token }],
            owner: Secp256k1.randomPrivateKey(),
          }),
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
        to: '0x0000000000000000000000000000000000000001',
        token,
      } as const
      await accounts.pay(payment)
      methods.splice(0)
      failing = failures

      const error = await accounts
        .pay({ ...payment, signal: controller.signal })
        .then(
          () => 'sent',
          (error: unknown) => String(error),
        )
      const requests = methods.splice(0)
      const started = performance.now()
      await accounts.pay(payment)
      return {
        error,
        methods: requests.join(', '),
        // A hold of the aborted payment's fill would keep the next one waiting for a second.
        next: performance.now() - started < 900 ? 'sent' : 'waited',
      }
    }

    expect({
      connection: await pay([connection]),
      'missing access key': await pay([missing]),
      'missing access key, then connection': await pay([missing, connection]),
    }).toMatchInlineSnapshot(`
      {
        "connection": {
          "error": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "next": "sent",
        },
        "missing access key": {
          "error": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
          "next": "sent",
        },
        "missing access key, then connection": {
          "error": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction, eth_fillTransaction",
          "next": "sent",
        },
      }
    `)
  })

  test('pay rejects with the reason of its signal once it aborts before or during the check of a whole limit that also pays the fee', async () => {
    const token = '0x20c0000000000000000000000000000000000000'

    /** Pays the whole limit with a signal that aborts at the request `method`, if any. */
    async function pay(method?: 'eth_call' | 'eth_fillTransaction') {
      const controller = new AbortController()
      const methods: string[] = []
      // The fill names no fee token, so the check reads the one of the account.
      const node = payTransport({
        preferred: token,
        sent: methods,
        sponsored: false,
      })({ retryCount: 0 })
      const accounts = Accounts.create({
        chain: 4217,
        clientId: 'tempo-example-mobile',
        plugins: [
          viem({
            transport: custom(
              {
                request(args) {
                  if (args.method === method)
                    controller.abort(
                      new Error('The app cancelled the payment.'),
                    )
                  return node.request(args)
                },
              },
              { retryCount: 0 },
            ),
          }),
        ],
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })
      const error = await accounts
        .pay({
          amount: '1',
          session: Session.from({
            accessKey: createAccessKey({
              chainId: 4217,
              limits: [
                { limit: 1_000_000n, token },
                {
                  limit: 1_000_000n,
                  token: '0x20c0000000000000000000000000000000000001',
                },
              ],
              owner: Secp256k1.randomPrivateKey(),
            }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
          signal: controller.signal,
          to: '0x0000000000000000000000000000000000000001',
          token,
        })
        .then(
          () => 'sent',
          (error: Error) => `${error.name}: ${error.message.split(':')[0]}`,
        )
      return { error, methods: [...new Set(methods)].join(', ') }
    }

    expect({
      'at the fill': await pay('eth_fillTransaction'),
      'at the read of the fee token': await pay('eth_call'),
      'no abort': await pay(),
    }).toMatchInlineSnapshot(`
      {
        "at the fill": {
          "error": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction",
        },
        "at the read of the fee token": {
          "error": "Error: The app cancelled the payment.",
          "methods": "eth_fillTransaction, eth_call",
        },
        "no abort": {
          "error": "Actions.account.PageRequiredError: No browser window",
          "methods": "eth_fillTransaction, eth_call",
        },
      }
    `)
  })

  test("sends a payment of a fixed session's whole limit through a `transport` whose fill a fee payer signs", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem({ transport: payTransport({ sent, sponsored: true }) })],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const result = await accounts.pay({
      amount: '1',
      session,
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    })

    // One fill shows the fee payer, whose signature the sent transaction keeps, and the send fills
    // no more.
    expect({ transaction: result.transaction, sent }).toMatchInlineSnapshot(`
      {
        "sent": [
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
          "feePayerSignature",
        ],
        "transaction": "0x1111111111111111111111111111111111111111111111111111111111111111",
      }
    `)
  })

  test("throws PageRequiredError for a payment of a fixed session's whole limit whose fee the `relay` route refuses to pay, and sends no transaction", async () => {
    const { accounts, relayed, sent } = relayedPayment({ sponsored: false })

    const error = await accounts
      .pay({
        amount: '1',
        session: limitedSession({ limit: 1_000_000n }),
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    // The sender would pay the fee from the same limit, so the chain would revert the transfer and
    // charge its fee.
    expect({
      error: error?.name,
      relayed: [...new Set(relayed)],
      sends: sent.filter((method) => method.startsWith('eth_sendRaw')),
    }).toMatchInlineSnapshot(`
      {
        "error": "Actions.account.PageRequiredError",
        "relayed": [
          "eth_fillTransaction",
        ],
        "sends": [],
      }
    `)
  })

  test("throws PageRequiredError for a payment of a local session's whole limit whose fee the `relay` route refuses to pay, beside a `device` plugin, and sends no transaction", async () => {
    const store = Store.memory()
    const { accessKey } = limitedSession({ limit: 1_000_000n })
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: {
            accessKey,
            address: accessKey!.account,
            kind: 'local',
            revision: 1,
          },
        },
        version: 0,
      },
    )
    const { accounts, sent } = relayedPayment({
      plugins: [device({ onCode: () => {} })],
      sponsored: false,
      store,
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

    // Tempo ID grants a local session no access key, so no retry raises its limit.
    expect({
      error: error?.name,
      sends: sent.filter((method) => method.startsWith('eth_sendRaw')),
    }).toMatchInlineSnapshot(`
      {
        "error": "Actions.account.PageRequiredError",
        "sends": [],
      }
    `)
  })

  test("sends a payment below a fixed session's whole limit from the account once the `relay` route refuses to pay its fee", async () => {
    const { accounts, sent } = relayedPayment({ sponsored: false })

    // The node stand-in reverts each transfer whose fee the sender pays, so only the send counts.
    await accounts
      .pay({
        amount: '1',
        session: limitedSession({ limit: 2_000_000n }),
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .catch(() => undefined)

    expect(sent.filter((method) => method.startsWith('eth_sendRaw')))
      .toMatchInlineSnapshot(`
      [
        "eth_sendRawTransactionSync",
      ]
    `)
  })

  test("sends a payment of a fixed session's whole limit whose fee the `relay` route pays, with one fill", async () => {
    const { accounts, relayed, sent } = relayedPayment({ sponsored: true })

    const { transaction } = await accounts.pay({
      amount: '1',
      session: limitedSession({ limit: 1_000_000n }),
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    })

    expect({ relayed, sent, transaction }).toMatchInlineSnapshot(`
      {
        "relayed": [
          "eth_fillTransaction",
        ],
        "sent": [
          "eth_sendRawTransactionSync",
          "feePayerSignature",
        ],
        "transaction": "0x1111111111111111111111111111111111111111111111111111111111111111",
      }
    `)
  })

  test("appends the client's `dataSuffix` to the calldata of a sponsored payment of a fixed session's whole limit", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const data: string[] = []
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          dataSuffix: '0xdeadbeef',
          transport: payTransport({ data, sent, sponsored: true }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    await accounts.pay({
      amount: '1',
      session,
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    })

    expect(data.map((value) => value.slice(-8))).toMatchInlineSnapshot(`
      [
        "deadbeef",
      ]
    `)
  })

  test("returns the receipt of a sponsored payment of a fixed session's whole limit that the node took but answered before its receipt, and sends it once", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          transport: payTransport({ accepted: true, sent, sponsored: true }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = Session.from({
      accessKey: createAccessKey({
        chainId: 4217,
        limits: [
          {
            limit: 1_000_000n,
            token: '0x20c0000000000000000000000000000000000000',
          },
        ],
        owner,
      }),
      accessToken: 'access-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
      user: { email: 'user@example.com', id: 'user_1' },
    })

    const result = await accounts.pay({
      amount: '1',
      session,
      to: '0x0000000000000000000000000000000000000001',
      token: '0x20c0000000000000000000000000000000000000',
    })

    // The node's code 4 holds the hash, whose receipt settles the payment with no second fill
    // or send.
    expect({
      sent,
      transaction: result.transaction,
    }).toMatchInlineSnapshot(`
      {
        "sent": [
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
          "feePayerSignature",
          "eth_getTransactionReceipt",
        ],
        "transaction": "0x1111111111111111111111111111111111111111111111111111111111111111",
      }
    `)
  })

  test("opens the payment page for a payment above the access key's limit, and sends nothing to the node", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            accessKey: createAccessKey({
              chainId: 4217,
              limits: [
                {
                  limit: 1_000_000n,
                  token: '0x20c0000000000000000000000000000000000000',
                },
              ],
              owner,
            }),
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const sent: string[] = []
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          // Nothing listens at the URL, so the transport records each request that would reach a node.
          transport: http('http://127.0.0.1:9', {
            async onFetchRequest(request) {
              const body = (await request.clone().json()) as { method: string }
              sent.push(body.method)
            },
            retryCount: 0,
          }),
        }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const error = await accounts
      .pay({
        amount: '5',
        to: '0x0000000000000000000000000000000000000001',
        token: '0x20c0000000000000000000000000000000000000',
      })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    // The test runs outside a page, where the payment page rejects.
    expect({ name: error?.name, sent }).toMatchInlineSnapshot(`
      {
        "name": "Actions.account.PageRequiredError",
        "sent": [],
      }
    `)
  })

  test('writes no registration mark for a transaction that lands after its access key left the session', async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    const accessKey = createAccessKey({ chainId: 4217, owner })
    const address = KeyAuthorization.fromRpc(accessKey.keyAuthorization).address
    const name = `tempo-id:registered:${JSON.stringify([4217, accessKey.account.toLowerCase(), address.toLowerCase()])}`
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",4217]',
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
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    const { keyAuthorizationManager } = accounts.viem
      .account as Account.AccessKeyAccount
    await accounts.signOut()

    // A transaction in flight at the sign-out lands, and Viem removes the authorization.
    await keyAuthorizationManager!.remove({
      accessKey: address,
      address: accessKey.account,
      chainId: 4217,
    })

    expect(await store.getItem(name)).toMatchInlineSnapshot(`undefined`)
  })

  test("reads the owner's account with the held access token while a refresh runs beside it, when the token holds for over 5 seconds", async () => {
    const store = Store.memory()
    const owner = Secp256k1.randomPrivateKey()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","client_test",42431]',
      {
        state: {
          session: Session.from({
            accessKey: createAccessKey({ chainId: 4217, owner }),
            accessToken: 'access-token',
            expiresAt: Date.now() + 20_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const requests: string[] = []
    let release = () => {}
    const answer = new Promise<void>((resolve) => {
      release = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'client_test',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const { pathname } = new URL(request.url)
        requests.push(
          `${request.method} ${pathname} ${request.headers.get('authorization')}`,
        )
        if (pathname !== '/oauth2/token')
          return Response.json(
            { error: 'temporarily_unavailable' },
            { status: 503 },
          )
        // The token endpoint answers only after the poll, so a read that waits for the refresh
        // sends no request before then.
        await answer
        return Response.json({
          access_token: 'new-access-token',
          expires_in: 3600,
          refresh_token: 'new-refresh-token',
        })
      }) as typeof globalThis.fetch,
      plugins: [
        viem({ transport: http('http://127.0.0.1:9', { retryCount: 0 }) }),
      ],
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // The session's access key is on another chain, so the owner signs, and the signature reads
    // the account first.
    const signature = accounts.viem.account
      .signMessage({ message: 'hello' })
      .catch((error: unknown) => error)
    const sent = await expect
      .poll(() => requests.length)
      .toBe(2)
      .then(
        () => [...requests].sort(),
        () => [...requests].sort(),
      )
      .finally(release)
    await signature

    expect(sent).toMatchInlineSnapshot(`
      [
        "GET /v1/account Bearer access-token",
        "POST /oauth2/token null",
      ]
    `)
  })

  test("throws OwnerRequiredError before any request or ceremony when the user's one passkey owns no shared account", async () => {
    const setup = await coordinated()
    const shared = TempoViem.Account.fromConfig({
      address: 'infer',
      owners: [address(), address()],
      threshold: 2,
    })

    const error = await setup.accounts.viem
      .sendTransactionSync({ account: shared, calls: [{ to: address() }] })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Plugins.viem.OwnerRequiredError: No passkey of the user owns the account. Pass the owner that approves the transaction as \`owner\`, or sign in as one of the account's owners.]`,
    )
    expect({
      ceremonies: setup.ceremonies,
      sent: setup.sent,
    }).toMatchInlineSnapshot(`
      {
        "ceremonies": 0,
        "sent": [],
      }
    `)
  })

  test("passes an approval by `hash` of a configurable account with a local owner to Viem unchanged, which requires its `owner`, and the user's passkey signs nothing", async () => {
    const setup = await coordinated()
    const cosigner = TempoViem.Account.fromSecp256k1(
      Secp256k1.randomPrivateKey(),
    )
    const shared = TempoViem.Account.fromConfig({
      address: 'infer',
      owners: [cosigner],
      threshold: 1,
    })

    const error = await setup.accounts.viem
      .sendTransactionSync({ account: shared, hash: `0x${'ab'.repeat(32)}` })
      .catch((error: Error & { details?: string }) => error.details)

    expect({
      ceremonies: setup.ceremonies,
      error,
      sent: setup.sent,
    }).toMatchInlineSnapshot(`
      {
        "ceremonies": 0,
        "error": "A local owner account is required to approve a stored configurable account transaction.",
        "sent": [],
      }
    `)
  })

  test("drops the material of a revoked access key after `accessKey.revokeSync` returns, also for a caller that holds the session's lock, such as a refresh's `before`", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const root = TempoViem.Account.fromSecp256k1(owner)
    let held: Plugin.Context | undefined
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        dialog({ privateKey: owner }),
        viem({
          retry: false,
          transport: revokeTransport({ account: root.address }),
        }),
        Plugin.from({ id: 'probe', setup: (context) => void (held = context) }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = await accounts.dialog.signIn()
    const accessKey = session.accessKey!.keyAuthorization
      .keyId as Address.Address
    const material = async () => {
      const entry = (await accounts.session.get())?.accessKey
      return !!entry && ('keyPair' in entry || 'privateKey' in entry)
    }

    const before = await material()
    const status = await held!.session.exclusive(async () => {
      const result = await accounts.viem.accessKey.revokeSync({
        accessKey,
        account: root,
        feeToken: '0x20c0000000000000000000000000000000000001',
      })
      return result.receipt.status
    })

    expect({ before, status }).toMatchInlineSnapshot(`
      {
        "before": true,
        "status": "success",
      }
    `)
    await expect.poll(material).toBe(false)
  })

  test("drops the material of a revoked access key on the chain of the send of `accessKey.revokeSync`, also if the caller's chain object changes during the wait", async () => {
    const owner = Secp256k1.randomPrivateKey()
    const root = TempoViem.Account.fromSecp256k1(owner)
    // What the node runs while it holds the receipt.
    let during: (() => void) | undefined
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://app.example.com',
      plugins: [
        dialog({ privateKey: owner }),
        viem({
          retry: false,
          transport: revokeTransport({
            account: root.address,
            during: () => during?.(),
          }),
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const session = await accounts.dialog.signIn()
    const accessKey = session.accessKey!.keyAuthorization
      .keyId as Address.Address
    const chain = { ...accounts.viem.chain }
    // The app moves its chain object to another chain after the send.
    during = () => {
      chain.id = 4217
    }

    const result = await accounts.viem.accessKey.revokeSync({
      accessKey,
      account: root,
      chain,
      feeToken: '0x20c0000000000000000000000000000000000001',
    })

    expect(result.receipt.status).toMatchInlineSnapshot(`"success"`)
    await expect
      .poll(async () => {
        const entry = (await accounts.session.get())?.accessKey
        return !!entry && ('keyPair' in entry || 'privateKey' in entry)
      })
      .toBe(false)
  })

  test("runs the plugins' `afterSignIn` hooks when the cleanup of `accessKey.revokeSync` reads another user's session from a store that tells the instance of no change", async () => {
    const owners = {
      x: Secp256k1.randomPrivateKey(),
      y: Secp256k1.randomPrivateKey(),
    }
    const root = TempoViem.Account.fromSecp256k1(owners.x)
    const names = new Map(
      Object.entries(owners).map(([name, owner]) => [
        TempoViem.Account.fromSecp256k1(owner).address.toLowerCase(),
        name,
      ]),
    )
    // A store of other processes, such as `Store.redis`, tells an instance of no saved change.
    const { connect: _connect, ...store } = Store.memory()
    const signIns: string[] = []
    // What the node runs while it holds the receipt.
    let during: (() => Promise<void>) | undefined
    const transport = revokeTransport({
      account: root.address,
      during: () => during?.(),
    })
    const create = (owner: `0x${string}`) =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        plugins: [
          dialog({ privateKey: owner }),
          viem({ retry: false, transport }),
          Plugin.from({
            hooks: {
              afterSignIn: (_context, session) =>
                void signIns.push(
                  names.get(session.account!.address.toLowerCase()) ?? '',
                ),
            },
            id: 'probe',
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create(owners.x)
    const other = create(owners.y)
    const session = await accounts.dialog.signIn()
    const accessKey = session.accessKey!.keyAuthorization
      .keyId as Address.Address
    // Another process signs in another user while the node holds the receipt.
    during = async () => {
      during = undefined
      await other.dialog.signIn()
    }

    await accounts.viem.accessKey.revokeSync({
      accessKey,
      account: root,
      feeToken: '0x20c0000000000000000000000000000000000001',
    })

    await expect.poll(() => signIns).toHaveLength(3)
    const current = await accounts.session.get()
    expect({
      account: names.get(current!.account!.address.toLowerCase()),
      signIns,
    }).toMatchInlineSnapshot(`
      {
        "account": "y",
        "signIns": [
          "x",
          "y",
          "y",
        ],
      }
    `)
  })

  /**
   * Returns an instance on Tempo signed in to a Tempo Account whose one owner is a passkey that
   * counts its ceremonies, over a transport that records each method and returns `null`.
   */
  async function coordinated() {
    const counter = { ceremonies: 0 }
    const sent: string[] = []
    const passkey = TempoViem.Account.fromHeadlessWebAuthn(
      P256.randomPrivateKey(),
      { origin: 'https://app.example.com', rpId: 'app.example.com' },
    )
    const counted = {
      ...passkey,
      sign: (parameters: Parameters<typeof passkey.sign>[0]) => {
        counter.ceremonies++
        return passkey.sign(parameters)
      },
    }
    const accounts = Accounts.create({
      chain: tempo.id,
      clientId: 'https://app.example.com',
      plugins: [
        viem({
          chain: tempo,
          retry: false,
          transport: custom({
            request(args) {
              sent.push(args.method)
              return Promise.resolve(null)
            },
          }),
        }),
        Plugin.from({
          actions: (context) => ({
            async seed() {
              const account = TempoAccount.from({
                ...TempoViem.Account.fromConfig({
                  address: 'infer',
                  owners: [counted as never],
                  threshold: 1,
                }),
                keys: [],
                owner: 'webAuthn',
                realm: { id: 'default', name: 'Default' },
              } as never)
              await context.session.change().commit(
                SignIn.toSession({
                  accessToken: 'access-token',
                  account,
                  expiresAt: Date.now() + 60 * 60 * 1000,
                  receivedAt: Date.now(),
                  user: { email: 'user@example.com', id: 'user_1' },
                } as never),
              )
            },
          }),
          id: 'seed',
        }),
      ],
      store: Store.memory(),
    } as never) as any
    await accounts.seed.seed()
    return {
      accounts,
      get ceremonies() {
        return counter.ceremonies
      },
      sent,
    }
  }

  /** Returns a random address. */
  function address() {
    return Address.fromPublicKey(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )
  }
})

describe('viem on a Worker', () => {
  test('opens no per-registration topic without FinalizationRegistry', async () => {
    const bundle = await Esbuild.build({
      bundle: true,
      conditions: ['workerd', 'worker', 'browser'],
      external: ['cloudflare:workers'],
      format: 'esm',
      platform: 'browser',
      stdin: {
        contents: `
          import { Secp256k1 } from 'ox'
          import * as Accounts from '../Accounts.ts'
          import * as Store from '../Store.ts'
          import { dialog } from '../test/dialog.ts'
          import { viem } from './viem.ts'

          export default {
            async fetch() {
              const topics = new Map()
              const store = Store.from({
                ...Store.memory(),
                connect(key, listener) {
                  const peers = topics.get(key) ?? new Set()
                  topics.set(key, peers)
                  peers.add(listener)
                  return message => {
                    for (const peer of peers)
                      if (peer !== listener) queueMicrotask(() => peer(message))
                  }
                },
              })
              const accounts = Accounts.create({
                chain: 42431,
                clientId: 'https://app.example.com',
                plugins: [dialog({ privateKey: Secp256k1.randomPrivateKey() }), viem()],
                store,
              })
              await accounts.dialog.signIn()
              const registrations = [...topics.keys()].filter(key => key.startsWith('tempo-id:registered:'))
              return Response.json([typeof FinalizationRegistry, registrations.length])
            },
          }
        `,
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const worker = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2025-01-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        script: bundle.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => worker.dispose())

    const response = await worker.dispatchFetch('http://localhost/')
    if (!response.ok) throw new Error(await response.text())
    expect(await response.json()).toMatchInlineSnapshot(`
      [
        "undefined",
        0,
      ]
    `)
  })

  test('recovers a local registration hold after its owner and queued Worker requests end', async () => {
    const bundle = await Esbuild.build({
      bundle: true,
      conditions: ['workerd', 'worker', 'browser'],
      external: ['cloudflare:workers'],
      format: 'esm',
      platform: 'browser',
      stdin: {
        contents: `
          import { createActor, waitFor } from 'xstate'
          import * as Lock from '../internal/Lock.ts'
          import { memory } from '../Store.ts'
          import { machines } from './viem.ts'
          const queues = new Map()
          const idleLock = Lock.create(queues)
          const store = memory()
          let first
          let fresh = 0
          const names = ['unused', 'revisit', 'queued', 'live']
          const abandon = (name, lease) => {
            void idleLock(name, () => new Promise(() => {}), { lease })
          }
          const arrivals = () => {
            for (let i = 0; i < 64; i++) abandon(String(++fresh), 10)
          }
          export default {
            async fetch(request) {
              const path = new URL(request.url).pathname
              if (path === '/idle') {
                abandon('unused', 10)
                abandon('revisit', 2000)
                abandon('queued', 10)
                abandon('queued', 10)
                abandon('live', 60_000)
                arrivals()
                return Response.json(names.filter((name) => queues.has(name)))
              }
              if (path === '/sweep') {
                await idleLock('unrelated', async () => {})
                // Add a batch after each sweep, even if the previous pass never wrapped.
                if (!queues.has('unused')) arrivals()
                return Response.json(names.filter((name) => queues.has(name)))
              }
              const entered = Promise.withResolvers()
              const lock = (...args) => {
                const result = store.lock(...args)
                entered.resolve()
                return result
              }
              const machine = machines.hold.provide({ actors: { lock: machines.locked({ ...store, lock }, 'key:hold') } })
              const start = () => {
                const actor = createActor(machine, { input: { shared: true } }).start()
                actor.send({ type: 'fill.start' })
                return actor
              }
              const held = (actor) => waitFor(actor, (state) => state.matches('filling'), { timeout: 15_000 })
              const actor = start()
              if (!first) {
                await held(actor)
                first = actor
                return Response.json(first.getSnapshot().value)
              }
              if (new URL(request.url).pathname === '/queue') {
                // End the request after the lock invocation has joined the shared queue.
                await entered.promise
                return Response.json(actor.getSnapshot().value)
              }
              // The first request ended before its timer ran. The waiter acquired on its own.
              const later = start()
              await held(actor)
              const states = [first.getSnapshot().value, actor.getSnapshot().value, later.getSnapshot().value]
              actor.stop()
              await held(later)
              states.push(later.getSnapshot().value)
              later.stop()
              return Response.json(states)
            },
          }
        `,
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const worker = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-10-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        script: bundle.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => worker.dispose())

    const idle = await worker.dispatchFetch('http://localhost/idle')
    expect(await idle.json()).toMatchInlineSnapshot(`
      [
        "unused",
        "revisit",
        "queued",
        "live",
      ]
    `)
    // Each new request resumes the sweep on an unrelated name. Arrivals outpace each batch.
    await expect
      .poll(
        async () => {
          const swept = await worker.dispatchFetch('http://localhost/sweep')
          return swept.json()
        },
        { interval: 100, timeout: 10_000 },
      )
      .toEqual(['live'])

    const first = await worker.dispatchFetch('http://localhost/first')
    expect(await first.json()).toMatchInlineSnapshot(`"filling"`)
    for (let i = 0; i < 3; i++) {
      const queued = await worker.dispatchFetch('http://localhost/queue')
      expect(await queued.json()).toMatchInlineSnapshot(`"locking"`)
    }
    const next = await worker.dispatchFetch('http://localhost/next')
    expect(await next.json()).toMatchInlineSnapshot(`
      [
        "filling",
        "filling",
        "locking",
        "filling",
      ]
    `)
  }, 30_000)
})

describe('members', () => {
  test('behavior: an instance that reads no action holds at most 150 kB more than one without the plugin, and a later read returns one action', () => {
    // A script reads Node's collector after this flag.
    V8.setFlagsFromString('--expose-gc')
    const gc = Vm.runInNewContext('gc') as () => void
    const create = (plugins: readonly Plugin.Plugin[]) =>
      Accounts.create({
        chain: 'testnet',
        clientId: 'https://app.example',
        plugins,
        store: Store.memory(),
      })
    /** Returns the mean heap that an instance with the plugins of `plugins` holds, in bytes. */
    const measure = (plugins: () => readonly Plugin.Plugin[]) => {
      // The first instance holds what every later one shares, such as compiled code.
      create(plugins())
      gc()
      const before = process.memoryUsage().heapUsed
      const instances = Array.from({ length: 50 }, () => create(plugins()))
      gc()
      return (process.memoryUsage().heapUsed - before) / instances.length
    }

    const added = measure(() => [viem()]) - measure(() => [])
    const accounts = Accounts.create({
      chain: 'testnet',
      clientId: 'https://app.example',
      plugins: [viem()],
      store: Store.memory(),
    })

    // A server can create an instance for each request, and most requests call no action.
    expect(added).toBeLessThan(150_000)
    expect({
      kept: accounts.token === accounts.token,
      keptAction: accounts.token.transferSync === accounts.token.transferSync,
      listed: Object.keys(accounts).includes('token'),
    }).toMatchInlineSnapshot(`
      {
        "kept": true,
        "keptAction": true,
        "listed": true,
      }
    `)
  })

  test("keeps each action's helpers, such as `token.transfer.estimateGas`", () => {
    const accounts = Accounts.create({
      chain: 4217,
      clientId: 'https://app.example.com',
      plugins: [viem()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const helpers = Object.keys(accounts.token.transfer)

    expect(helpers).toEqual(Object.keys(accounts.viem.token.transfer))
    expect(helpers.length > 0).toMatchInlineSnapshot(`true`)
  })
})

describe('machines.claim', () => {
  /** Two transactions of one instance. */
  const first = Symbol('first')
  const second = Symbol('second')

  test('holds the protocol nonce from a claim until its send ends or a limit passes, and is free once the lock ended', () => {
    const [initial] = initialTransition(machines.claim)

    const claiming = step(initial, { holder: first, type: 'claim.start' })
    const held = step(claiming, { type: 'lock.taken' })
    const sending = step(held, { holder: first, type: 'transaction.signed' })
    const releasing = step(sending, { holder: first, type: 'send.end' })

    expect(
      [initial, claiming, held, sending, releasing].map(
        (snapshot) => snapshot.value,
      ),
    ).toMatchInlineSnapshot(`
      [
        "free",
        "claiming",
        "held",
        "sending",
        "releasing",
      ]
    `)
    expect(
      [
        step(held, { holder: first, type: 'claim.start' }),
        step(held, { holder: first, type: 'fill.refused' }),
        step(held, expiries.held),
        step(sending, { holder: first, type: 'claim.start' }),
        step(sending, expiries.sending),
        step(releasing, { type: 'lock.end' }),
      ].map((snapshot) => snapshot.value),
    ).toMatchInlineSnapshot(`
      [
        "held",
        "releasing",
        "releasing",
        "sending",
        "releasing",
        "free",
      ]
    `)
  })

  test('keeps the claim at the refusal of a transaction while another one of the instance holds it', () => {
    const [initial] = initialTransition(machines.claim)
    const shared = step(
      initial,
      { holder: first, type: 'claim.start' },
      { type: 'lock.taken' },
      { holder: second, type: 'claim.start' },
    )
    const refused = step(shared, { holder: first, type: 'fill.refused' })
    const later = step(
      initial,
      { holder: second, type: 'claim.start' },
      { type: 'lock.taken' },
    )
    const signed = step(shared, { holder: first, type: 'transaction.signed' })

    expect({
      both: step(refused, { holder: second, type: 'fill.refused' }).value,
      earlier: refused.value,
      // The claim of the refused transaction ended before, and a later one took the claim again.
      ended: step(later, { holder: first, type: 'fill.refused' }).value,
      later: step(shared, { holder: second, type: 'fill.refused' }).value,
      sent: step(signed, { holder: first, type: 'send.end' }).value,
      // Its signature came after its claim ended, so the later one keeps its state.
      late: step(later, { holder: first, type: 'transaction.signed' }).value,
      signed: step(signed, { holder: second, type: 'fill.refused' }).value,
    }).toMatchInlineSnapshot(`
      {
        "both": "releasing",
        "earlier": "held",
        "ended": "held",
        "late": "held",
        "later": "held",
        "sent": "held",
        "signed": "sending",
      }
    `)
  })

  test('keeps the claim for the send of each signed transaction, in any order', () => {
    const [initial] = initialTransition(machines.claim)
    const signed = step(
      initial,
      { holder: first, type: 'claim.start' },
      { type: 'lock.taken' },
      { holder: first, type: 'transaction.signed' },
      { holder: second, type: 'claim.start' },
      { holder: second, type: 'transaction.signed' },
    )
    const sent = step(signed, { holder: first, type: 'send.end' })

    expect({
      both: step(sent, { holder: second, type: 'send.end' }).value,
      signed: signed.value,
      // The end of a settled send again changes nothing.
      twice: step(sent, { holder: first, type: 'send.end' }).value,
      first: sent.value,
      second: step(signed, { holder: second, type: 'send.end' }).value,
    }).toMatchInlineSnapshot(`
      {
        "both": "releasing",
        "first": "sending",
        "second": "sending",
        "signed": "sending",
        "twice": "sending",
      }
    `)
  })

  test('keeps the time of a signed transaction once another one takes the claim, and starts it again at the signature of that one', () => {
    const clock = new SimulatedClock()
    const actor = createActor(machines.claim, { clock }).start()
    onTestFinished(() => {
      actor.stop()
    })
    actor.send({ holder: first, type: 'claim.start' })
    actor.send({ type: 'lock.taken' })
    actor.send({ holder: first, type: 'transaction.signed' })
    clock.increment(20_000)
    actor.send({ holder: second, type: 'claim.start' })
    clock.increment(9_000)
    actor.send({ holder: second, type: 'transaction.signed' })
    clock.increment(29_000)
    const signed = actor.getSnapshot().value
    clock.increment(1_000)
    const expired = actor.getSnapshot().value
    actor.send({ type: 'lock.end' })

    actor.send({ holder: first, type: 'claim.start' })
    actor.send({ type: 'lock.taken' })
    actor.send({ holder: first, type: 'transaction.signed' })
    clock.increment(25_000)
    actor.send({ holder: second, type: 'claim.start' })
    actor.send({ holder: second, type: 'fill.refused' })
    clock.increment(5_000)

    expect({
      expired,
      refused: actor.getSnapshot().value,
      signed,
    }).toMatchInlineSnapshot(`
      {
        "expired": "releasing",
        "refused": "releasing",
        "signed": "sending",
      }
    `)
  })

  test('gives a transaction that takes the claim late in the send of another one its own time to prepare', () => {
    const clock = new SimulatedClock()
    const actor = createActor(machines.claim, { clock }).start()
    onTestFinished(() => {
      actor.stop()
    })
    actor.send({ holder: first, type: 'claim.start' })
    actor.send({ type: 'lock.taken' })
    actor.send({ holder: first, type: 'transaction.signed' })
    clock.increment(29_000)
    actor.send({ holder: second, type: 'claim.start' })
    clock.increment(1_000)
    const expired = actor.getSnapshot()
    const signed = step(expired, { holder: second, type: 'transaction.signed' })
    // The end of the first send comes after its time, so it ends nothing.
    actor.send({ holder: first, type: 'send.end' })
    clock.increment(4_000)
    const preparing = actor.getSnapshot().value
    clock.increment(1_000)

    expect({
      expired: expired.value,
      preparing,
      sent: step(signed, { holder: second, type: 'send.end' }).value,
      signed: signed.value,
      unsigned: actor.getSnapshot().value,
    }).toMatchInlineSnapshot(`
      {
        "expired": "held",
        "preparing": "held",
        "sent": "releasing",
        "signed": "sending",
        "unsigned": "releasing",
      }
    `)
  })

  test('frees a claim once the last transaction that waits for another instance ends its wait', () => {
    const [initial] = initialTransition(machines.claim)
    const claiming = step(initial, { holder: first, type: 'claim.start' })
    const both = step(claiming, { holder: second, type: 'claim.start' })

    const one = step(both, { holder: first, type: 'fill.refused' })
    const none = step(one, { holder: second, type: 'fill.refused' })

    expect(
      [one, none].map((snapshot) => [
        snapshot.value,
        snapshot.context.holders.length,
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "claiming",
          1,
        ],
        [
          "free",
          0,
        ],
      ]
    `)
  })

  test('frees a claim whose wait for another instance or whose lock ends, and claims again after it', () => {
    const [initial] = initialTransition(machines.claim)
    const claiming = step(initial, { holder: first, type: 'claim.start' })

    const ended = step(claiming, { type: 'lock.end' })

    expect(
      [ended, step(ended, { holder: first, type: 'claim.start' })].map(
        (snapshot) => snapshot.value,
      ),
    ).toMatchInlineSnapshot(`
      [
        "free",
        "claiming",
      ]
    `)
  })

  test('reaches every state along its shortest paths, and handles every event type', () => {
    const snapshots = getShortestPaths(machines.claim, traversal).map(
      (path) => path.state,
    )

    const handled = new Set(
      snapshots.flatMap((snapshot) =>
        traversal
          .events(snapshot)
          .filter((event) => snapshot.can(event))
          .map((event) => event.type),
      ),
    )

    expect([...new Set(snapshots.map((snapshot) => snapshot.value))].sort())
      .toMatchInlineSnapshot(`
        [
          "claiming",
          "free",
          "held",
          "releasing",
          "sending",
        ]
      `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
  })

  /** The events of the timers that end a claim, by its state. */
  const expiries = {
    held: { type: 'xstate.after.turnLimit.claim.held' },
    sending: { type: 'xstate.after.sendLimit.claim.sending' },
  } as const

  /** A machine event, or the event of a timer. */
  type Step = machines.claim.Event | (typeof expiries)[keyof typeof expiries]

  /** Returns the snapshot after `steps`, in order, from `snapshot`. */
  function step(snapshot: machines.claim.Snapshot, ...steps: readonly Step[]) {
    return steps.reduce(
      (current, event) =>
        // The timers' events are not in `Event`, which the machine's types name, but the machine
        // handles them.
        getNextSnapshot(machines.claim, current, event as machines.claim.Event),
      snapshot,
    )
  }

  /** The events of each type that the runner, the lock, and the timers send from a snapshot. */
  const events: {
    [type in Step['type']]: (
      snapshot: machines.claim.Snapshot,
    ) => readonly Step[]
  } = {
    'claim.start': (snapshot) =>
      snapshot.matches('claiming') || snapshot.matches('releasing')
        ? []
        : ([
            { holder: first, type: 'claim.start' },
            { holder: second, type: 'claim.start' },
          ].filter(
            ({ holder }) => !snapshot.context.holders.includes(holder),
          ) as readonly Step[]),
    'fill.refused': () => [{ holder: first, type: 'fill.refused' }],
    'lock.end': (snapshot) =>
      snapshot.matches('free') ? [] : [{ type: 'lock.end' }],
    'lock.taken': (snapshot) =>
      snapshot.matches('claiming') ? [{ type: 'lock.taken' }] : [],
    'send.end': () => [{ holder: first, type: 'send.end' }],
    'transaction.signed': () => [{ holder: first, type: 'transaction.signed' }],
    'xstate.after.sendLimit.claim.sending': (snapshot) =>
      snapshot.matches('sending') ? [expiries.sending] : [],
    'xstate.after.turnLimit.claim.held': (snapshot) =>
      snapshot.matches('held') ? [expiries.held] : [],
  }

  /** The traversal of the machine's graph, keyed by the state. */
  const traversal = {
    // The traversal's type names only `Event`, though the machine handles every `Step`.
    events: (snapshot: machines.claim.Snapshot) =>
      Object.values(events).flatMap((fn) =>
        fn(snapshot),
      ) as readonly machines.claim.Event[],
    serializeState: (snapshot: machines.claim.Snapshot) =>
      JSON.stringify([
        snapshot.value,
        snapshot.context.holders.length,
        snapshot.context.signed.length,
      ]),
  }
})

describe('machines.hold', () => {
  test('uses the requested nonce for the hold of an unsigned fill that rewrites it', () => {
    const request = { nonce: '0x2a', nonceKey: '0xff' }
    const transaction = { nonce: '0x7', nonceKey: '0xff' }

    expect(
      machines.fillName('registration', { request, transaction }),
    ).toMatchInlineSnapshot(`"registration:255:42::0x"`)
    expect(
      machines.fillName('registration', { request: {}, transaction }),
    ).toMatchInlineSnapshot(`"registration:255:7::0x"`)
    expect(
      machines.fillName('registration', {
        request,
        transaction: { ...transaction, feePayerSignature: {} },
      }),
    ).toMatchInlineSnapshot(`"registration:255:7::0x"`)
    // A fill can omit the nonce key that the request names, or name another one, such as zero.
    expect(
      machines.fillName('registration', {
        request,
        transaction: { nonce: '0x2a' },
      }),
    ).toMatchInlineSnapshot(`"registration:255:42::0x"`)
    expect(
      machines.fillName('registration', {
        request,
        transaction: { nonce: '0x2a', nonceKey: '0x0' },
      }),
    ).toMatchInlineSnapshot(`"registration:0:42::0x"`)
  })

  test('holds the registration from a fill through its signature until a registration, a failure, or an expiry', () => {
    const [initial] = initialTransition(machines.hold)

    const filling = step(initial, { type: 'fill.start' })
    const filled = step(filling, { hold: 1, type: 'fill.done' })
    const sending = step(filled, { hold: 1, type: 'transaction.signed' })

    expect(
      [initial, filling, filled, sending].map((snapshot) => snapshot.value),
    ).toMatchInlineSnapshot(`
      [
        "free",
        "filling",
        "filled",
        "sending",
      ]
    `)
    expect(
      [
        step(filling, { hold: 1, type: 'fill.refused' }),
        step(filling, expiries.filling),
        step(filled, expiries.filled),
        step(sending, { type: 'registered' }),
        step(sending, { hold: 1, type: 'transaction.failed' }),
        step(sending, expiries.sending),
      ].map((snapshot) => snapshot.value),
    ).toMatchInlineSnapshot(`
      [
        "free",
        "free",
        "free",
        "free",
        "free",
        "free",
      ]
    `)
  })

  test('keeps the hold of a later fill at a result or a failed send of a fill whose hold expired', () => {
    const [initial] = initialTransition(machines.hold)

    const later = step(
      initial,
      { type: 'fill.start' },
      expiries.filling,
      { type: 'fill.start' },
      { hold: 1, type: 'fill.refused' },
      { hold: 1, type: 'fill.done' },
    )
    const refused = step(later, { hold: 2, type: 'fill.refused' })
    // A send of the first hold that fails after a second hold reached its send ends no hold.
    const sending = step(
      initial,
      { type: 'fill.start' },
      { hold: 1, type: 'fill.done' },
      { hold: 1, type: 'transaction.signed' },
      expiries.sending,
      { type: 'fill.start' },
      { hold: 2, type: 'fill.done' },
      { hold: 2, type: 'transaction.signed' },
      { hold: 1, type: 'transaction.failed' },
    )

    expect({
      later: [later.value, later.context.holds],
      refused: refused.value,
      sending: [sending.value, sending.context.holds],
    }).toMatchInlineSnapshot(`
      {
        "later": [
          "filling",
          2,
        ],
        "refused": "free",
        "sending": [
          "sending",
          2,
        ],
      }
    `)
  })

  test('takes over the hold of a signed charge for the next charge of its payment, with the same lock, and keeps it at the failure of the earlier one', () => {
    const events: string[] = []
    const actor = createActor(
      machines.hold.provide({
        actors: {
          lock: fromCallback((args) => {
            events.push('lock')
            args.sendBack({ type: 'lock.taken' })
            return () => events.push('release')
          }),
        },
      }),
      { input: { shared: true } },
    ).start()
    actor.send({ type: 'fill.start' })
    actor.send({ hold: 1, type: 'fill.done' })
    actor.send({ hold: 1, type: 'transaction.signed' })

    actor.send({ hold: 1, type: 'fill.supersede' })
    const filling = actor.getSnapshot()
    actor.send({ hold: 2, type: 'fill.done' })
    actor.send({ hold: 2, type: 'transaction.signed' })
    actor.send({ hold: 1, type: 'transaction.failed' })
    const sending = [actor.getSnapshot().value, ...events]
    actor.send({ hold: 2, type: 'transaction.failed' })

    expect({
      end: [actor.getSnapshot().value, ...events],
      filling: [filling.value, filling.context.holds],
      sending,
    }).toMatchInlineSnapshot(`
      {
        "end": [
          "free",
          "lock",
          "release",
        ],
        "filling": [
          "filling",
          2,
        ],
        "sending": [
          "sending",
          "lock",
        ],
      }
    `)
    actor.stop()
  })

  test('starts the lease of a lock in memory again for the hold that the next charge takes over, and for no other', async () => {
    const leases: number[] = []
    const lock = Lock.create()
    const store = Store.from({
      ...Store.memory(),
      lock: (key, fn, options) =>
        lock(
          key,
          (check, renew) =>
            (
              fn as (
                check: undefined,
                renew: (lease: number) => boolean,
              ) => ReturnType<typeof fn>
            )(check, (lease) => {
              leases.push(lease)
              return renew(lease)
            }),
          options,
        ),
    })
    const actor = createActor(
      machines.hold.provide({
        actors: { lock: machines.locked(store, 'registration') },
      }),
      { input: { shared: true } },
    ).start()
    actor.send({ type: 'fill.start' })
    await waitFor(actor, (snapshot) => snapshot.matches('filling'))
    actor.send({ hold: 1, type: 'fill.done' })
    actor.send({ hold: 1, type: 'transaction.signed' })
    const before = [...leases]

    actor.send({ hold: 1, type: 'fill.supersede' })
    actor.stop()

    expect({ after: leases, before }).toMatchInlineSnapshot(`
      {
        "after": [
          12000,
        ],
        "before": [],
      }
    `)
  })

  test('leases the lock of a local store for a second read of the mark and each stage of a hold', async () => {
    const leases: (number | undefined)[] = []
    const memory = Store.memory()
    const store = Store.from({
      ...memory,
      lock: (key, fn, options) => {
        leases.push(options?.lease)
        return memory.lock!(key, fn, options)
      },
    })
    const actor = createActor(
      machines.hold.provide({
        actors: { lock: machines.locked(store, 'registration') },
      }),
      { input: { shared: true } },
    ).start()

    actor.send({ type: 'fill.start' })
    await waitFor(actor, (snapshot) => snapshot.matches('filling'))
    actor.stop()

    expect(leases).toMatchInlineSnapshot(`
      [
        12000,
      ]
    `)
  })

  test('starts the time of a fill again once it reaches the node, and not for a fill of an earlier hold', () => {
    const clock = new SimulatedClock()
    const actor = createActor(machines.hold, { clock }).start()
    const values: unknown[] = []
    actor.send({ type: 'fill.start' })

    clock.increment(4_000)
    actor.send({ hold: 1, type: 'fill.sent' })
    clock.increment(4_000)
    values.push(actor.getSnapshot().value)
    actor.send({ hold: 0, type: 'fill.sent' })
    clock.increment(1_000)
    values.push(actor.getSnapshot().value)
    actor.stop()

    expect(values).toMatchInlineSnapshot(`
      [
        "filling",
        "free",
      ]
    `)
  })

  test('waits on a shared store for its lock, until it holds it or a registration, also past the longest hold of another process', () => {
    const [initial] = initialTransition(machines.hold, { shared: true })

    const locking = step(initial, { type: 'fill.start' })

    expect({
      locking: [locking.value, locking.context.holds],
      registered: step(locking, { type: 'registered' }).value,
      taken: step(locking, { type: 'lock.taken' }).value,
      // The wait outlasts each turn of another fill, so a fill overlaps no hold of a live process.
      turn: step(locking, expiries.filling, expiries.filled, expiries.sending)
        .value,
    }).toMatchInlineSnapshot(`
      {
        "locking": [
          "locking",
          1,
        ],
        "registered": "free",
        "taken": "filling",
        "turn": "locking",
      }
    `)
  })

  test('takes the lock of the store at the start of a hold, and ends it with the hold', () => {
    const events: string[] = []
    const actor = createActor(
      machines.hold.provide({
        actors: {
          lock: fromCallback((args) => {
            events.push('lock')
            args.sendBack({ type: 'lock.taken' })
            return () => events.push('release')
          }),
        },
      }),
      { input: { shared: true } },
    ).start()

    actor.send({ type: 'fill.start' })
    const held = [actor.getSnapshot().value, ...events]
    actor.send({ hold: 1, type: 'fill.done' })
    actor.send({ type: 'registered' })

    expect({ events, held, value: actor.getSnapshot().value })
      .toMatchInlineSnapshot(`
        {
          "events": [
            "lock",
            "release",
          ],
          "held": [
            "filling",
            "lock",
          ],
          "value": "free",
        }
      `)
    actor.stop()
  })

  test('starts one waiting fill at a time when the hold ends', async () => {
    const actor = createActor(machines.hold).start()
    actor.send({ type: 'fill.start' })
    const started: string[] = []
    const fill = async (name: string) => {
      while (!machines.free(actor.getSnapshot()))
        await waitFor(actor, machines.free)
      actor.send({ type: 'fill.start' })
      started.push(name)
    }

    const fills = [fill('a'), fill('b')]
    actor.send({ type: 'registered' })
    await expect.poll(() => started.length).toBe(1)
    const first = actor.getSnapshot().value
    actor.send({ hold: 2, type: 'fill.refused' })
    await Promise.all(fills)

    expect({ first, started }).toMatchInlineSnapshot(`
      {
        "first": "filling",
        "started": [
          "a",
          "b",
        ],
      }
    `)
    actor.stop()
  })

  test('reaches every state along its shortest paths, and handles every event type', () => {
    const snapshots = getShortestPaths(machines.hold, {
      ...traversal,
      input: { shared: true },
    }).map((path) => path.state)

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
        "filled",
        "filling",
        "free",
        "locking",
        "sending",
      ]
    `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
  })

  /** The events of the hold's expiries, which `after` sends in each state. */
  const expiries = {
    filled: { type: 'xstate.after.signLimit.hold.filled' },
    filling: { type: 'xstate.after.turnLimit.hold.filling' },
    sending: { type: 'xstate.after.turnLimit.hold.sending' },
  } as const

  /** A machine event, or the event of an expiry. */
  type Step = machines.hold.Event | (typeof expiries)[keyof typeof expiries]

  /** Returns the snapshot after `steps`, in order, from `snapshot`. */
  function step(snapshot: machines.hold.Snapshot, ...steps: readonly Step[]) {
    return steps.reduce(
      (current, event) =>
        // The expiries' events are not in `Event`, which the machine's types name, but the
        // machine handles them.
        getNextSnapshot(machines.hold, current, event as machines.hold.Event),
      snapshot,
    )
  }

  /** The events of each type that the runner sends from a snapshot. */
  const events: {
    [type in Step['type']]: (
      snapshot: machines.hold.Snapshot,
    ) => readonly Step[]
  } = {
    // The runner sends the result of the current hold, and of an earlier, expired one.
    'fill.done': (snapshot) =>
      snapshot.matches('filling')
        ? [
            { hold: snapshot.context.holds, type: 'fill.done' },
            { hold: snapshot.context.holds - 1, type: 'fill.done' },
          ]
        : [],
    'fill.refused': (snapshot) =>
      snapshot.matches('locking') ||
      snapshot.matches('filling') ||
      snapshot.matches('filled')
        ? [
            { hold: snapshot.context.holds, type: 'fill.refused' },
            { hold: snapshot.context.holds - 1, type: 'fill.refused' },
          ]
        : [],
    'fill.sent': (snapshot) =>
      snapshot.matches('filling')
        ? [
            { hold: snapshot.context.holds, type: 'fill.sent' },
            { hold: snapshot.context.holds - 1, type: 'fill.sent' },
          ]
        : [],
    'fill.start': (snapshot) =>
      snapshot.matches('free') ? [{ type: 'fill.start' }] : [],
    'fill.supersede': (snapshot) =>
      snapshot.matches('sending')
        ? [{ hold: snapshot.context.holds, type: 'fill.supersede' }]
        : [],
    'lock.taken': (snapshot) =>
      snapshot.matches('locking') ? [{ type: 'lock.taken' }] : [],
    registered: (snapshot) =>
      snapshot.matches('free') ? [] : [{ type: 'registered' }],
    'transaction.failed': (snapshot) =>
      snapshot.matches('sending')
        ? [
            { hold: snapshot.context.holds, type: 'transaction.failed' },
            { hold: snapshot.context.holds - 1, type: 'transaction.failed' },
          ]
        : [],
    'transaction.signed': (snapshot) =>
      snapshot.matches('filled')
        ? [{ hold: snapshot.context.holds, type: 'transaction.signed' }]
        : [],
    'xstate.after.signLimit.hold.filled': (snapshot) =>
      snapshot.matches('filled') ? [expiries.filled] : [],
    'xstate.after.turnLimit.hold.filling': (snapshot) =>
      snapshot.matches('filling') ? [expiries.filling] : [],
    'xstate.after.turnLimit.hold.sending': (snapshot) =>
      snapshot.matches('sending') ? [expiries.sending] : [],
  }

  /** The traversal of the machine's graph, keyed by the state. */
  const traversal = {
    // The traversal's type names only `Event`, though the machine handles every `Step`.
    events: (snapshot: machines.hold.Snapshot) =>
      Object.values(events).flatMap((fn) =>
        fn(snapshot),
      ) as readonly machines.hold.Event[],
    serializeState: (snapshot: machines.hold.Snapshot) =>
      JSON.stringify(snapshot.value),
  }
})

describe('machines.screen', () => {
  test('stays open while one of two calls waits, and closes at the last leave', () => {
    const [initial] = initialTransition(machines.screen)

    const two = step(initial, { type: 'call.join' }, { type: 'call.join' })
    const one = step(two, { type: 'call.leave' })
    const none = step(one, { type: 'call.leave' })

    expect(initial.value).toMatchInlineSnapshot(`"open"`)
    expect(two.context.waits).toMatchInlineSnapshot(`2`)
    expect(one.value).toMatchInlineSnapshot(`"open"`)
    expect(one.context.waits).toMatchInlineSnapshot(`1`)
    expect(machines.settled(one)).toMatchInlineSnapshot(`false`)
    expect(none.value).toMatchInlineSnapshot(`"abandoned"`)
    expect(machines.settled(none)).toMatchInlineSnapshot(`true`)
    expect(machines.resolved(none)).toMatchInlineSnapshot(`false`)
  })

  test('aborts the signal of the screen only once the last call leaves', () => {
    const { actor, signals } = start()
    actor.send({ type: 'call.join' })
    actor.send({ type: 'call.join' })

    actor.send({ type: 'call.leave' })
    const first = signals[0]?.aborted
    actor.send({ type: 'call.leave' })
    const last = signals[0]?.aborted

    expect(signals.length).toMatchInlineSnapshot(`1`)
    expect(first).toMatchInlineSnapshot(`false`)
    expect(last).toMatchInlineSnapshot(`true`)
    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"abandoned"`)
  })

  test('resolves for a call that stays after another call left', async () => {
    const { actor, gate } = start()
    actor.send({ type: 'call.join' })
    actor.send({ type: 'call.join' })
    actor.send({ type: 'call.leave' })

    gate.resolve()
    const snapshot = await waitFor(actor, machines.settled)

    expect(snapshot.value).toMatchInlineSnapshot(`"resolved"`)
    expect(machines.resolved(snapshot)).toMatchInlineSnapshot(`true`)
  })

  test('rejects with the error of the screen', async () => {
    const { actor, gate } = start()
    actor.send({ type: 'call.join' })

    gate.reject(new Error('The user closed the screen.'))
    const snapshot = await waitFor(actor, machines.settled)

    expect(snapshot.value).toMatchInlineSnapshot(`"rejected"`)
    expect(machines.resolved(snapshot)).toMatchInlineSnapshot(`false`)
    expect(snapshot.context.error).toMatchInlineSnapshot(
      `[Error: The user closed the screen.]`,
    )
  })

  test('reaches every state along its shortest paths, handles every event type, and counts no call in a screen that each call left', () => {
    const snapshots = getShortestPaths(machines.screen, traversal).map(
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
        "abandoned",
        "open",
        "rejected",
        "resolved",
      ]
    `)
    expect([...handled].sort()).toEqual(Object.keys(events).sort())
    expect(
      snapshots
        .filter((snapshot) => snapshot.matches('abandoned'))
        .every((snapshot) => snapshot.context.waits === 0),
    ).toBe(true)
  })

  /** The event that the invoked screen sends when it resolves. */
  const done = { output: undefined, type: 'xstate.done.actor.show' } as const

  /** The event that the invoked screen sends when it rejects. */
  const failure = {
    error: new Error('The user closed the screen.'),
    type: 'xstate.error.actor.show',
  } as const

  /** A machine event, or an event that the machine's invoked screen sends. */
  type Step = machines.screen.Event | typeof done | typeof failure

  /** Returns the snapshot after `steps`, in order, from `snapshot`. */
  function step(snapshot: machines.screen.Snapshot, ...steps: readonly Step[]) {
    return steps.reduce(
      (current, event) =>
        // The invoked screen's events are not in `Event`, which the machine's types name, but the
        // machine handles them.
        getNextSnapshot(
          machines.screen,
          current,
          event as machines.screen.Event,
        ),
      snapshot,
    )
  }

  /**
   * The events of each type that the machine receives from a snapshot: its own, and those of its
   * invoked screen. A call leaves only while it waits, and the traversal joins at most two calls.
   */
  const events: {
    [type in Step['type']]: (
      snapshot: machines.screen.Snapshot,
    ) => readonly Step[]
  } = {
    'call.join': (snapshot) =>
      snapshot.context.waits < 2 ? [{ type: 'call.join' }] : [],
    'call.leave': (snapshot) =>
      snapshot.context.waits > 0 ? [{ type: 'call.leave' }] : [],
    'xstate.done.actor.show': () => [done],
    'xstate.error.actor.show': () => [failure],
  }

  /** The traversal of the machine's graph, keyed by the state and the count of calls that wait. */
  const traversal = {
    // The traversal's type names only `Event`, though the machine handles every `Step`.
    events: (snapshot: machines.screen.Snapshot) =>
      [
        ...events['call.join'](snapshot),
        ...events['call.leave'](snapshot),
        ...events['xstate.done.actor.show'](snapshot),
        ...events['xstate.error.actor.show'](snapshot),
      ] as readonly machines.screen.Event[],
    serializeState: (snapshot: machines.screen.Snapshot) =>
      JSON.stringify([snapshot.value, snapshot.context.waits]),
  }

  /**
   * Starts the machine with a screen that settles with `gate`, and records the signal of each
   * screen that it shows.
   */
  function start() {
    const gate = Promise.withResolvers<void>()
    const signals: AbortSignal[] = []
    const actor = createActor(
      machines.screen.provide({
        actors: {
          show: fromPromise<void>((args) => {
            signals.push(args.signal)
            return gate.promise
          }),
        },
      }),
    ).start()
    return { actor, gate, signals }
  }
})

/**
 * Returns an access key of the account of `options.owner` on `options.chainId`, with its private key,
 * that expires after `options.expiry` seconds.
 */
function createAccessKey(options: {
  chainId: number
  /** Seconds until the access key expires. Defaults to an hour. */
  expiry?: number | undefined
  /** The access key's token limits. Absent, the access key spends any amount. */
  limits?: readonly { limit: bigint; token: `0x${string}` }[] | undefined
  owner: `0x${string}`
}) {
  const privateKey = Secp256k1.randomPrivateKey()
  const authorization = KeyAuthorization.from({
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    chainId: BigInt(options.chainId),
    expiry: Math.floor(Date.now() / 1000) + (options.expiry ?? 3600),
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

/** Sends a fill, which the relay transport sends to the relay route. */
function fill(accounts: ReturnType<typeof relayInstance>) {
  return accounts.viem.request({
    method: 'eth_fillTransaction',
    params: [{}],
  } as never)
}

/** Returns an instance whose `viem` plugin sends its fills to a relay route through `fetch`. */
function relayInstance(options: {
  fetch: typeof globalThis.fetch
  relay?: viem.Options['relay']
  store: Store.Store
}) {
  const { fetch, relay = 'https://app.example.com/relay', store } = options
  return Accounts.create({
    chain: 42431,
    clientId: 'https://app.example.com',
    fetch,
    plugins: [
      viem({
        relay,
        transport: http('http://127.0.0.1:9', { retryCount: 0 }),
      }),
    ],
    store,
    url: 'http://127.0.0.1:9',
  })
}

/** Returns a session whose access key spends at most `limit` base units of pathUSD on chain 4217. */
function limitedSession(options: { limit: bigint }) {
  return Session.from({
    accessKey: createAccessKey({
      chainId: 4217,
      limits: [
        {
          limit: options.limit,
          token: '0x20c0000000000000000000000000000000000000',
        },
      ],
      owner: Secp256k1.randomPrivateKey(),
    }),
    accessToken: 'access-token',
    expiresAt: Date.now() + 60 * 60 * 1000,
    user: { email: 'user@example.com', id: 'user_1' },
  })
}

/**
 * Returns an instance on chain 4217 whose `relay` route records each method in `relayed`, and whose
 * node records each in `sent`. With `sponsored`, the route's fee payer signs each fill. Otherwise the
 * route refuses each caller with 403, as an `authorize` does.
 */
function relayedPayment(options: {
  /** The plugins beside `viem`. Defaults to none. */
  plugins?: readonly ReturnType<typeof device>[] | undefined
  sponsored: boolean
  /** The instance's store. Defaults to an empty one. */
  store?: Store.Store | undefined
}) {
  const { plugins = [], sponsored, store = Store.memory() } = options
  const relayed: string[] = []
  const sent: string[] = []
  const node = payTransport({ sent, sponsored })({})
  const sponsor = payTransport({ sent: relayed, sponsored: true })({})
  // Viem prepares a transaction whose fill the route refused with these reads of the node.
  const reads: Record<string, unknown> = {
    eth_call: `0x${'00'.repeat(32 * 5)}`,
    eth_estimateGas: '0x186a0',
    eth_getBlockByNumber: {
      baseFeePerGas: '0x1',
      number: '0x1',
      timestamp: '0x1',
    },
    eth_getTransactionCount: '0x7',
    eth_maxPriorityFeePerGas: '0x1',
  }
  const accounts = Accounts.create({
    chain: 4217,
    clientId: 'https://app.example.com',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = (await new Request(input, init).json()) as {
        id: number
        method: string
        params: unknown
      }
      if (!sponsored) {
        relayed.push(body.method)
        return Response.json({ error: 'access_denied' }, { status: 403 })
      }
      return Response.json({
        id: body.id,
        jsonrpc: '2.0',
        result: await sponsor.request(body as never),
      })
    }) as typeof globalThis.fetch,
    plugins: [
      ...plugins,
      viem({
        relay: 'https://app.example.com/relay',
        transport: custom({
          request: (args) =>
            Promise.resolve(reads[args.method] ?? node.request(args)),
        }),
      }),
    ],
    store,
    url: 'http://127.0.0.1:9',
  })
  return { accounts, relayed, sent }
}

/** Returns a store that holds a session of `user_1` without a refresh token, which expires at `expiresAt`. */
async function sessionStore(options: { expiresAt?: number | undefined } = {}) {
  const store = Store.memory()
  await store.setItem(
    'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
    {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: options.expiresAt ?? Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    },
  )
  return store
}

/** Returns a relay route that records the `Authorization` header of each request. */
function relayRoute() {
  const authorizations: (string | null)[] = []
  return {
    authorizations,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      authorizations.push(request.headers.get('authorization'))
      const body = (await request.json()) as { id: number }
      return Response.json({ id: body.id, jsonrpc: '2.0', result: {} })
    }) as typeof globalThis.fetch,
  }
}

/** Returns whether a transaction waits for the claim of a protocol nonce by another instance. */
async function claimWaits() {
  const { pending = [] } = await globalThis.navigator.locks.query()
  return pending.some((lock) => lock.name?.startsWith('tempo-id:nonce:'))
}

/** A transaction of one call, which pays its fee in a token that the transport of `sharedInstance` accepts. */
const transaction = {
  calls: [{ data: '0x', to: '0x00000000000000000000000000000000000000aa' }],
  feeToken: '0x20c0000000000000000000000000000000000001',
} as const

/**
 * Returns an instance of one process on `store`, or on the `Store.file` at `path`, with its own
 * handle on the file, signed in by `owner`. Its transport records each fill, send, and receipt in
 * `log`, and holds the receipt until `landed` resolves. Its store records each lock of a
 * registration's hold.
 */
function sharedInstance(
  options: {
    /** The chain of the instance. Defaults to 42431. */
    chain?: 4217 | 42431 | undefined
    landed?: Promise<void> | undefined
    /** Whether the store has a `lock`, which the default store of a page lacks. Defaults to `true`. */
    lock?: boolean | undefined
    log: string[]
    name: string
    /** Receives the nonce key of each fill, or `protocol` for a fill without one. */
    nonceKeys?: string[] | undefined
    owner: `0x${string}`
    /** Returns whether the node reverts a fill for a spent limit. Absent, it fills each one. */
    reverts?: (() => boolean) | undefined
  } & ({ path: string } | { store: Store.Store }),
) {
  const { chain = 42431, lock = true, log, name, nonceKeys, owner } = options
  const store = 'store' in options ? options.store : File.create(options.path)
  return Accounts.create({
    chain,
    clientId: 'https://app.example.com',
    plugins: [
      dialog({ privateKey: owner }),
      viem({
        retry: false,
        transport: custom({
          async request(args: { method: string; params?: unknown }) {
            const [first] = (args.params ?? []) as readonly unknown[]
            if (args.method === 'eth_chainId') return Hex.fromNumber(chain)
            if (args.method === 'eth_fillTransaction') {
              const request = first as Record<string, unknown>
              log.push(
                `${name}:fill:${request.keyAuthorization ? 'authorization' : 'none'}`,
              )
              nonceKeys?.push(
                `${name}:${typeof request.nonceKey === 'string' ? request.nonceKey : 'protocol'}`,
              )
              if (options.reverts?.())
                throw new RpcRequestError({
                  body: args,
                  error: {
                    code: 3,
                    message:
                      'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
                  },
                  url: '',
                })
              return {
                raw: '0x',
                tx: {
                  ...request,
                  chainId: Hex.fromNumber(chain),
                  gas: '0x186a0',
                  maxFeePerGas: '0x3b9aca00',
                  maxPriorityFeePerGas: '0x1',
                  nonce: request.nonce ?? '0x7',
                  nonceKey: request.nonceKey ?? '0x0',
                  type: '0x76',
                },
              }
            }
            if (args.method === 'eth_sendRawTransactionSync') {
              const envelope = TxEnvelopeTempo.deserialize(
                first as TxEnvelopeTempo.Serialized,
              )
              log.push(`${name}:send`)
              await options.landed
              log.push(`${name}:receipt`)
              const hash = `0x${'11'.repeat(32)}`
              return {
                blockHash: `0x${'22'.repeat(32)}`,
                blockNumber: '0x1',
                contractAddress: null,
                cumulativeGasUsed: '0x5208',
                effectiveGasPrice: '0x1',
                from: (
                  envelope.signature as
                    | { userAddress?: string | undefined }
                    | undefined
                )?.userAddress,
                gasUsed: '0x5208',
                logs: [],
                logsBloom: `0x${'00'.repeat(256)}`,
                status: '0x1',
                to: '0x00000000000000000000000000000000000000aa',
                transactionHash: hash,
                transactionIndex: '0x0',
                type: '0x76',
              }
            }
            throw new Error(`Unexpected request: ${args.method}`)
          },
        }),
      }),
    ],
    store: Store.from({
      ...store,
      lock: lock
        ? (key, fn, options) => {
            if (!key.endsWith(':hold')) return store.lock!(key, fn, options)
            log.push(`${name}:lock`)
            return store.lock!(
              key,
              (check) => {
                log.push(`${name}:locked`)
                return fn(check)
              },
              options,
            )
          }
        : undefined,
    }),
    url: 'http://127.0.0.1:9',
  })
}

/**
 * Returns the log of two instances, `a` and `b`, on one `Store.memory`, which each send the first
 * transaction of one access key. The transaction of `b` waits for the lock for 200 milliseconds, as
 * long as the send of another process on a remote node takes.
 */
async function contended(options: {
  /** Whether the first read of the registration's mark by `b` rejects. Defaults to `false`. */
  failsFirstRead?: boolean | undefined
  nonceKey: 'expiring' | bigint
}) {
  const { failsFirstRead = false, nonceKey } = options
  const request = { ...transaction, nonceKey }
  const owner = Secp256k1.randomPrivateKey()
  const store = Store.memory()
  const log: string[] = []
  const landed = Promise.withResolvers<void>()
  const a = sharedInstance({
    landed: landed.promise,
    log,
    name: 'a',
    owner,
    store,
  })
  await a.dialog.signIn()
  let fails = failsFirstRead
  const b = sharedInstance({
    log,
    name: 'b',
    owner,
    store: Store.from({
      ...store,
      async getItem(key) {
        if (fails && key.startsWith('tempo-id:registered:')) {
          fails = false
          throw new Error('The read failed.')
        }
        return await store.getItem(key)
      },
    }),
  })
  await b.session.get()

  const first = a.viem.sendTransactionSync(request)
  await expect.poll(() => log.includes('a:send')).toBe(true)
  const second = b.viem.sendTransactionSync(request)
  await expect.poll(() => log.includes('b:lock')).toBe(true)
  const waiting = performance.now()
  await expect.poll(() => performance.now() - waiting).toBeGreaterThan(200)
  landed.resolve()
  await Promise.all([first, second])
  return log
}

/** The logs of the instances that `stalled` returns. */
const logs = new WeakMap<object, string[]>()

/** Returns the log of an instance that `stalled` returns. */
function log(accounts: object) {
  return logs.get(accounts)!
}

/**
 * Returns an instance `a` of one process, signed in on a `Store.file` of a new folder, and `hold`,
 * which takes the lock of its access key's registration from another handle on the file, as another
 * process does, until the function that it returns ends the lock.
 */
async function stalled() {
  const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
  onTestFinished(() =>
    Fs.rm(directory, { force: true, maxRetries: 10, recursive: true }),
  )
  const path = Path.join(directory, 'store.json')
  const entries: string[] = []
  const accounts = sharedInstance({
    log: entries,
    name: 'a',
    owner: Secp256k1.randomPrivateKey(),
    path,
  })
  logs.set(accounts, entries)
  await accounts.dialog.signIn()
  const { accessKey } = (await accounts.session.get())!
  const address = KeyAuthorization.fromRpc(accessKey!.keyAuthorization).address
  const name = `tempo-id:registered:${JSON.stringify([42431, accessKey!.account.toLowerCase(), address.toLowerCase()])}`
  async function hold() {
    let stop = () => {}
    const stopped = new Promise<void>((resolve) => {
      stop = resolve
    })
    let held: Promise<unknown> = Promise.resolve()
    await new Promise<void>((resolve) => {
      held = File.create(path).lock!(`${name}:hold`, () => {
        resolve()
        return stopped
      })
    })
    const release = async () => {
      stop()
      await held
    }
    onTestFinished(release)
    return release
  }
  /** Leaves the lock file of a process that stopped during its hold, which renews it no more. */
  async function abandon() {
    const digest = new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(`${name}:hold`),
      ),
    )
    const hash = Array.from(digest, (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    const lock = `${Path.resolve(path)}.${hash}.lock`
    await Fs.writeFile(lock, crypto.randomUUID(), { flag: 'wx', mode: 0o600 })
    const past = new Date(Date.now() - 60_000)
    await Fs.utimes(lock, past, past)
  }
  return { abandon, accounts, hold }
}

/**
 * Returns a transport of chain 4217 that records each method in `sent`, and `feePayerSignature`
 * for a sent transaction that holds one. Its fill carries a fee payer's signature when
 * `sponsored`, as a sponsor relay's does. Its send returns a receipt, or if `accepted`, the
 * node's code 4, after which the receipt's read returns it.
 */
function payTransport(options: {
  /** Whether the node takes the transaction but answers before its receipt (EIP-7966). */
  accepted?: boolean | undefined
  /** The key authorization that the fill attaches. */
  authorization?: object | undefined
  /**
   * The balance of the account after its transaction, in base units, which the node answers beside
   * a limit of 100. Absent, the node answers neither read.
   */
  balance?: bigint | undefined
  /** Receives the block of each read of the balance. */
  blocks?: unknown[] | undefined
  /** Receives the calldata of each call that the node receives. */
  data?: string[] | undefined
  /** The fee token that the fill names. */
  feeToken?: string | undefined
  /** The chain ID of the fill. Defaults to mainnet. */
  filledChain?: `0x${string}` | undefined
  /** Whether the node answers the read of a token. Defaults to `true`. */
  metadata?: boolean | undefined
  /** The fee token of the fee manager. Absent, the node answers no read of it or of a token. */
  preferred?: `0x${string}` | undefined
  /** The error, without arguments, that the replay of a reverted transfer reverts with. Absent, the replay succeeds. */
  revert?: `error ${string}()` | undefined
  /** The error, without arguments, that the replay after the block of the transfer reverts with. Absent, the balance decides. */
  revertAfter?: `error ${string}()` | undefined
  sent: string[]
  sponsored: boolean
}) {
  const { accepted, data, feeToken, sent, sponsored } = options
  // The transfer succeeds if its fee spends none of its limit.
  const succeeds = sponsored || feeToken !== undefined
  const respond = (args: { method: string; params?: unknown }) => {
    const [first, block] = (args.params ?? []) as readonly unknown[]
    sent.push(args.method)
    if (args.method === 'eth_chainId') return '0x1079'
    if (args.method === 'eth_blockNumber') return '0x1'
    if (args.method === 'eth_getTransactionReceipt') {
      if (first !== `0x${'11'.repeat(32)}`) return null
      return receipt(undefined)
    }
    if (args.method === 'eth_call' && options.balance !== undefined) {
      // The replay after the block sends its call without a list.
      const request = first as {
        calls?: readonly { data: Hex.Hex }[]
        data?: Hex.Hex
      }
      const calldata = request.calls?.[0]?.data ?? request.data!
      const selector = calldata.slice(0, 10)
      if (selector === AbiFunction.getSelector('function balanceOf(address)')) {
        options.blocks?.push(block)
        return Hex.fromNumber(options.balance, { size: 32 })
      }
      if (
        selector ===
        AbiFunction.getSelector('function transfer(address, uint256)')
      ) {
        // A replay on the parent block, where the balance still holds the amount, succeeds.
        const after = block === '0x1'
        const revert = after ? options.revertAfter : options.revert
        const [, amount] = AbiFunction.decodeData(
          AbiFunction.from('function transfer(address, uint256)'),
          calldata,
        )
        const data = (() => {
          if (revert) return AbiError.encode(AbiError.from(revert))
          if (!after || options.balance >= amount) return undefined
          return AbiError.encode(
            AbiError.from(
              'error InsufficientBalance(uint256, uint256, address)',
            ),
            [options.balance, amount, Tokens.ousd(4217).address],
          )
        })()
        if (data)
          throw new RpcRequestError({
            body: args,
            error: { code: 3, data, message: 'execution reverted' },
            url: '',
          })
        return Hex.fromNumber(1, { size: 32 })
      }
      return Hex.concat(
        Hex.fromNumber(100_000_000n, { size: 32 }),
        Hex.fromNumber(0, { size: 32 }),
      )
    }
    if (args.method === 'eth_call' && options.preferred) {
      if ((first as { to?: string }).to)
        return `0x${options.preferred.slice(2).padStart(64, '0')}`
      if (options.metadata === false)
        throw new Error('the node answers no read of a token')
      // The deployless multicall of a token's metadata. A string result also decodes as each
      // numeric field.
      return encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: Array.from({ length: 6 }, () => ({
          returnData: encodeFunctionResult({
            abi: Abis.tip20,
            functionName: 'currency',
            result: 'USD',
          }),
          success: true,
        })),
      })
    }
    if (args.method === 'eth_fillTransaction') {
      const request = first as Record<string, unknown>
      return {
        raw: '0x',
        tx: {
          ...request,
          chainId: options.filledChain ?? '0x1079',
          ...(feeToken ? { feeToken } : {}),
          ...(options.authorization
            ? { keyAuthorization: options.authorization }
            : {}),
          ...(sponsored
            ? {
                feePayerSignature: {
                  r: `0x${'33'.repeat(32)}`,
                  s: `0x${'44'.repeat(32)}`,
                  yParity: '0x0',
                },
              }
            : {}),
          gas: '0x186a0',
          maxFeePerGas: '0x3b9aca00',
          maxPriorityFeePerGas: '0x1',
          // The node keeps the nonce that a request names, and fills one otherwise.
          nonce: request.nonce ?? '0x7',
          nonceKey: request.nonceKey ?? '0x0',
          type: '0x76',
        },
      }
    }
    if (args.method === 'eth_sendRawTransactionSync') {
      const envelope = TxEnvelopeTempo.deserialize(
        first as TxEnvelopeTempo.Serialized,
      )
      if (envelope.feePayerSignature) sent.push('feePayerSignature')
      for (const call of envelope.calls) if (call.data) data?.push(call.data)
      if (accepted)
        throw Object.assign(new Error('The node stopped its wait.'), {
          code: 4,
          data: `0x${'11'.repeat(32)}`,
        })
      return receipt(envelope.from)
    }
    throw new Error(`Unexpected request: ${args.method}`)
  }
  function receipt(from: string | undefined) {
    return {
      blockHash: `0x${'22'.repeat(32)}`,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x5208',
      effectiveGasPrice: '0x1',
      from: '0x0000000000000000000000000000000000000002',
      gasUsed: '0x5208',
      // The chain reverts a transfer whose fee the limit pays, since the fee spends the rest.
      logs: succeeds
        ? [
            {
              address: '0x20c0000000000000000000000000000000000000',
              blockHash: `0x${'22'.repeat(32)}`,
              blockNumber: '0x1',
              data: '0x00000000000000000000000000000000000000000000000000000000000f4240',
              logIndex: '0x0',
              removed: false,
              topics: [
                '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                `0x${'00'.repeat(12)}${from?.slice(2) ?? '00'.repeat(20)}`,
                `0x${'00'.repeat(31)}01`,
              ],
              transactionHash: `0x${'11'.repeat(32)}`,
              transactionIndex: '0x0',
            },
          ]
        : [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: succeeds ? '0x1' : '0x0',
      to: '0x20c0000000000000000000000000000000000000',
      transactionHash: `0x${'11'.repeat(32)}`,
      transactionIndex: '0x0',
      type: '0x76',
    }
  }
  return custom({
    request: (args: { method: string; params?: unknown }) =>
      Promise.resolve().then(() => respond(args)),
  })
}

/**
 * Returns a transport of chain 42431 whose node answers each transaction with a successful receipt
 * of a `KeyRevoked` event of `account`, for the access key of the call's `revokeKey`. It runs
 * `during` while it holds the receipt.
 */
function revokeTransport(options: {
  /** The account whose access key the receipt revokes. */
  account: Address.Address
  /** Runs while the node holds the receipt. */
  during?: (() => Promise<void> | void) | undefined
}) {
  const { account, during } = options
  const pad = (address: string) => `0x${'00'.repeat(12)}${address.slice(2)}`
  return custom({
    async request(args: { method: string; params?: unknown }) {
      const [first] = (args.params ?? []) as readonly unknown[]
      if (args.method === 'eth_chainId') return '0xa5bf'
      if (args.method === 'eth_fillTransaction') {
        const request = first as Record<string, unknown>
        return {
          raw: '0x',
          tx: {
            ...request,
            chainId: '0xa5bf',
            gas: '0x186a0',
            maxFeePerGas: '0x3b9aca00',
            maxPriorityFeePerGas: '0x1',
            nonce: '0x7',
            nonceKey: '0x0',
            type: '0x76',
          },
        }
      }
      if (args.method === 'eth_sendRawTransactionSync') {
        const envelope = TxEnvelopeTempo.deserialize(
          first as TxEnvelopeTempo.Serialized,
        )
        // The argument of `revokeKey(address)` is the last word of its calldata.
        const accessKey = `0x${envelope.calls[0]!.data!.slice(-40)}`
        await during?.()
        return {
          blockHash: `0x${'22'.repeat(32)}`,
          blockNumber: '0x1',
          contractAddress: null,
          cumulativeGasUsed: '0x5208',
          effectiveGasPrice: '0x1',
          from: account,
          gasUsed: '0x5208',
          logs: [
            {
              address: Addresses.accountKeychain,
              blockHash: `0x${'22'.repeat(32)}`,
              blockNumber: '0x1',
              data: '0x',
              logIndex: '0x0',
              removed: false,
              topics: [
                encodeEventTopics({
                  abi: Abis.accountKeychain,
                  eventName: 'KeyRevoked',
                })[0],
                pad(account),
                pad(accessKey),
              ],
              transactionHash: `0x${'11'.repeat(32)}`,
              transactionIndex: '0x0',
            },
          ],
          logsBloom: `0x${'00'.repeat(256)}`,
          status: '0x1',
          to: Addresses.accountKeychain,
          transactionHash: `0x${'11'.repeat(32)}`,
          transactionIndex: '0x0',
          type: '0x76',
        }
      }
      throw new Error(`Unexpected request: ${args.method}`)
    },
  })
}
