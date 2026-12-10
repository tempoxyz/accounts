import type { RpcRequest } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  concat,
  custom,
  encodeAbiParameters,
  http as viem_http,
  MethodNotFoundRpcError,
  parseUnits,
  toFunctionSelector,
  type Address,
  type BaseError,
  type Chain,
} from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { fillTransaction, sendTransactionSync } from 'viem/actions'
import {
  Account,
  Actions,
  Addresses,
  Capabilities,
  Tick,
  Transaction,
  VirtualAddress,
} from 'viem/tempo'
import { tempo, tempoModerato } from 'viem/tempo/chains'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vp/test'

import { accounts, addresses, chain, getClient, http } from '../../../../test/config.js'
import { createServer, type Server } from '../../../../test/utils.js'
import * as Kv from '../../Kv.js'
import type * as Tokenlist from '../tokenlist.js'
import { relay } from './relay.js'

const userAccount = accounts[9]!
const feePayerAccount = accounts[0]!
const recipient = accounts[7]!

/**
 * Tokens the relay handler probes for fee-token resolution. The default
 * `resolveTokens` fetches `tokenlist.tempo.xyz`, which doesn't know about
 * the localnet chain — so tests inject this list explicitly.
 */
const localnetTokens = [
  {
    address: '0x20c0000000000000000000000000000000000000',
    decimals: 6,
    name: 'pathUSD',
    symbol: 'pathUSD',
  },
  {
    address: '0x20c0000000000000000000000000000000000001',
    decimals: 6,
    name: 'alphaUSD',
    symbol: 'alphaUSD',
  },
  {
    address: '0x20c0000000000000000000000000000000000002',
    decimals: 6,
    name: 'betaUSD',
    symbol: 'betaUSD',
  },
  {
    address: '0x20c0000000000000000000000000000000000003',
    decimals: 6,
    name: 'thetaUSD',
    symbol: 'thetaUSD',
  },
] as const

/** Case-insensitive lookup into balanceDiffs keyed by address. */
function findDiffs(
  balanceDiffs: Capabilities.FillTransactionCapabilities['balanceDiffs'],
  address: string,
) {
  return Object.entries(balanceDiffs ?? {}).find(
    ([addr]) => addr.toLowerCase() === address.toLowerCase(),
  )?.[1]
}

/** Extracts relay virtual-address metadata while viem's public type catches up. */
function virtualAddresses(capabilities: Capabilities.FillTransactionCapabilities | undefined) {
  return (
    capabilities as
      | (Capabilities.FillTransactionCapabilities & {
          virtualAddresses?: Record<Address, Address | null> | undefined
        })
      | undefined
  )?.virtualAddresses
}

/** A simple transfer call for tests that just need a valid transaction. */
const transferCall = () =>
  Actions.token.transfer.call({
    token: addresses.alphaUsd,
    to: recipient.address,
    amount: 1n,
  })

beforeAll(async () => {
  // Fund userAccount with alphaUsd for fees + transfers.
  const rpc = getClient()
  await Actions.token.mintSync(rpc, {
    account: accounts[0]!,
    token: addresses.alphaUsd,
    amount: parseUnits('100', 6),
    to: userAccount.address,
  })
  // Confirm the preference before a relay can cache the previous on-chain value.
  await sendTransactionSync(rpc, {
    account: userAccount,
    feeToken: addresses.alphaUsd,
    calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
    throwOnReceiptRevert: true,
  })
})

describe('default', () => {
  let client: ReturnType<typeof getClient<typeof chain>>
  let server: Server

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('default: returns filled transaction with capabilities', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(transaction.gas).toBeDefined()
    expect(transaction.nonce).toBeDefined()
  })

  test('behavior: proxies other methods to RPC node', async () => {
    const chainId = await client.request({ method: 'eth_chainId' })
    expect(Number(chainId)).toMatchInlineSnapshot(`${chain.id}`)
  })

  test('behavior: surfaces upstream RPC errors as JSON-RPC errors', async () => {
    // grantRoles reverts with Unauthorized when caller is not an admin
    // (eth_call defaults `from` to the zero address). We expect the relay to
    // forward the revert as a structured JSON-RPC error response (HTTP 200
    // with `error.code`/`error.data`), not a 500.
    const call = Actions.token.grantRoles.call({
      token: addresses.alphaUsd,
      role: 'issuer',
      to: recipient.address,
    })

    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ to: call.to, data: call.data }, 'latest'],
      }),
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      id: number
      jsonrpc: string
      error: { code: number; message: string; data?: string }
    }
    // Drop `message` from the snapshot — it embeds the upstream RPC URL/port
    // and viem version, which are nondeterministic.
    const { message: _message, ...errorRest } = body.error
    expect({ ...body, error: errorRest }).toMatchInlineSnapshot(`
    	{
    	  "error": {
    	    "code": 3,
    	    "data": "0x82b42900",
    	  },
    	  "id": 1,
    	  "jsonrpc": "2.0",
    	}
    `)
  })

  test('behavior: returns actionable error for eth_signRawTransaction without feePayer', async () => {
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_signRawTransaction',
        params: ['0x00'],
      }),
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      id: number
      jsonrpc: string
      error: { code: number; message: string }
    }
    expect(body.error.code).toBe(-32601)
    expect(body.error.message).toContain('fee payer')
    expect(body.error.message).toContain('Handler.relay()')
  })

  test('behavior: handles JSON-RPC batch requests', async () => {
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'eth_chainId', params: [] },
      ]),
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { id: number; result: string }[]
    expect(Array.isArray(body)).toBe(true)
    expect(body).toHaveLength(2)
    expect(body[0]!.id).toBe(1)
    expect(body[1]!.id).toBe(2)
    expect(Number(body[0]!.result)).toBe(chain.id)
    expect(Number(body[1]!.result)).toBe(chain.id)
  })
})

describe('behavior: with feePayer', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>
  let requests: RpcRequest.RpcRequest[] = []

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'Test Sponsor',
          url: 'https://test.com',
        },
        onRequest: async (request) => {
          requests.push(request)
        },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  afterEach(() => {
    requests = []
  })

  test('default: returns sponsored tx with feePayerSignature', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(transaction.feePayerSignature).toBeDefined()
    expect(requests.map(({ method }) => method)).toMatchInlineSnapshot(`
      [
        "eth_fillTransaction",
      ]
    `)
  })

  test('behavior: returns sponsor capabilities', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })
    const meta = result.capabilities

    expect(meta?.sponsored).toBe(true)
    expect(meta?.sponsor).toMatchInlineSnapshot(`
      {
        "address": "${feePayerAccount.address}",
        "name": "Test Sponsor",
        "url": "https://test.com",
      }
    `)
  })

  test('behavior: sponsored tx can be signed and broadcast', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })
    const signed = await userAccount.signTransaction(transaction as never)
    const receipt = (await getClient().request({
      method: 'eth_sendRawTransactionSync' as never,
      params: [signed],
    })) as { feePayer?: string | undefined }

    expect(receipt.feePayer).toBe(feePayerAccount.address.toLowerCase())
  })

  test('behavior: missing from returns error capability when errors capability is enabled', async () => {
    const result = await fillTransaction(client, {
      calls: [transferCall()],
      capabilities: { errors: true },
    })
    expect(result.capabilities).toMatchInlineSnapshot(`
    	{
    	  "error": {
    	    "errorName": "unknown",
    	    "message": "unknown account",
    	  },
    	  "sponsored": false,
    	}
    `)
  })
})

describe('behavior: with feePayer.feeToken', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  const sponsorFeeToken = '0x20c0000000000000000000000000000000000000' as const // pathUSD

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          feeToken: sponsorFeeToken,
        },
        resolveTokens: () => localnetTokens,
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('default: sponsor.feeToken is used when request omits feeToken', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })
    expect(transaction.feeToken?.toLowerCase()).toBe(sponsorFeeToken)
    expect(transaction.feePayerSignature).toBeDefined()
  })

  test('behavior: sponsor.feeToken overrides request feeToken on sponsored fills', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feeToken: addresses.alphaUsd as Address,
    })
    expect(transaction.feeToken?.toLowerCase()).toBe(sponsorFeeToken)
    expect(transaction.feePayerSignature).toBeDefined()
  })

  test('behavior: request feeToken wins when sponsorship is opted out via feePayer:false', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: false as never,
      feeToken: addresses.alphaUsd as Address,
    })
    expect(transaction.feeToken?.toLowerCase()).toBe(addresses.alphaUsd.toLowerCase())
    expect(transaction.feePayerSignature).toBeUndefined()
  })

  test('behavior: broadcast tx receipt records the sponsor.feeToken', async () => {
    // Fill via relay (where override kicks in), then sign + broadcast manually.
    // viem's `sendTransactionSync` with a hydrated account does local prep and
    // would skip the relay's `eth_fillTransaction`, bypassing the override.
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feeToken: addresses.alphaUsd as Address,
    })
    expect(transaction.feeToken?.toLowerCase()).toBe(sponsorFeeToken)

    const signed = await userAccount.signTransaction(transaction as never)
    const receipt = (await getClient().request({
      method: 'eth_sendRawTransactionSync' as never,
      params: [signed],
    })) as { feePayer?: string | undefined; feeToken?: string | undefined }

    expect(receipt.feePayer).toBe(feePayerAccount.address.toLowerCase())
    expect(receipt.feeToken?.toLowerCase()).toBe(sponsorFeeToken)
  })

  test('behavior: raw sponsor signing restores sponsor.feeToken when envelope omits feeToken', async () => {
    const rpc = getClient({ account: userAccount, chain, transport: http() })
    const { transaction } = await fillTransaction(rpc, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: true as never,
    })
    const partial = await userAccount.signTransaction({ ...transaction, feePayer: true } as never)
    expect([null, undefined]).toContain(
      Transaction.deserialize(partial as `0x76${string}`).feeToken,
    )

    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_signRawTransaction',
        params: [partial],
      }),
    })
    const body = (await response.json()) as { result: `0x76${string}` }
    const feeToken = Transaction.deserialize(body.result).feeToken as Address | undefined

    expect(feeToken?.toLowerCase()).toBe(sponsorFeeToken)
  })

  test('behavior: raw sponsor signing restores token-list default before validation', async () => {
    let feeToken_validated: Address | undefined
    const customServer = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          validate: (request) => {
            feeToken_validated = request.feeToken as Address | undefined
            return true
          },
        },
        resolveTokens: () => localnetTokens,
      }).listener,
    )
    const rpc = getClient({ account: userAccount, chain, transport: http() })
    const { transaction } = await fillTransaction(rpc, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: true as never,
    })
    const partial = await userAccount.signTransaction({ ...transaction, feePayer: true } as never)

    try {
      const response = await fetch(customServer.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_signRawTransaction',
          params: [partial],
        }),
      })
      const body = (await response.json()) as { result: `0x76${string}` }
      const feeToken = Transaction.deserialize(body.result).feeToken as Address | undefined

      expect(feeToken_validated?.toLowerCase()).toBe(sponsorFeeToken)
      expect(feeToken?.toLowerCase()).toBe(sponsorFeeToken)
    } finally {
      customServer.close()
    }
  })
})

describe('behavior: with app-provided feePayer URL', () => {
  let appServer: Server
  let walletServer: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    // App relay: has a fee payer account and signs transactions.
    appServer = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'App Sponsor',
          url: 'https://app.example.com',
        },
      }).listener,
    )

    // Wallet relay: no fee payer configured — proxies to app relay.
    walletServer = await createServer(
      relay({
        chains: [chain],
        internal_allowUnsafeUrls: true,
        transports: { [chain.id]: http() },
      }).listener,
    )

    client = getClient({ transport: http(walletServer.url) })
  })

  afterAll(() => {
    appServer.close()
    walletServer.close()
  })

  test('default: proxies fill to app relay and returns sponsored tx', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: appServer.url as never,
    })

    expect(transaction.feePayerSignature).toBeDefined()
    expect(transaction.gas).toBeDefined()
  })

  test('behavior: relays sponsor metadata from app relay', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: appServer.url as never,
    })

    expect(result.capabilities?.sponsored).toBe(true)
    expect(result.capabilities?.sponsor).toMatchInlineSnapshot(`
      {
        "address": "${feePayerAccount.address}",
        "name": "App Sponsor",
        "url": "https://app.example.com",
      }
    `)
  })

  test('behavior: sponsored tx from app relay can be signed and broadcast', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: appServer.url as never,
    })
    const signed = await userAccount.signTransaction(transaction as never)
    const receipt = (await getClient().request({
      method: 'eth_sendRawTransactionSync' as never,
      params: [signed],
    })) as { feePayer?: string | undefined }

    expect(receipt.feePayer).toBe(feePayerAccount.address.toLowerCase())
  })
})

describe('behavior: app-provided feePayer URL that redirects', () => {
  let appServer: Server
  let redirectServer: Server
  let walletServer: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    // App relay that signs, reachable only through the redirect below.
    appServer = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'App Sponsor',
          url: 'https://app.example.com',
        },
      }).listener,
    )

    // Answers every request with a redirect to the app relay.
    redirectServer = await createServer((_request, response) => {
      response.writeHead(307, { location: appServer.url })
      response.end()
    })

    walletServer = await createServer(
      relay({
        chains: [chain],
        internal_allowUnsafeUrls: true,
        transports: { [chain.id]: http() },
      }).listener,
    )

    client = getClient({ transport: http(walletServer.url) })
  })

  afterAll(() => {
    appServer.close()
    redirectServer.close()
    walletServer.close()
  })

  test('behavior: does not follow the redirect', async () => {
    const error = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: redirectServer.url as never,
    }).then(
      () => undefined,
      (error: BaseError) => error,
    )

    // The fill fails on the redirect response itself, not elsewhere.
    expect(error?.name).toMatchInlineSnapshot(`"TransactionExecutionError"`)
    expect(error?.details.match(/(Status|Details): [\w ]+/g)).toMatchInlineSnapshot(`
      [
        "Status: 307",
        "Details: Temporary Redirect",
      ]
    `)
  })
})

describe('behavior: with app-provided feePayer URL + autoSwap', () => {
  let appServer: Server
  let walletServer: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    // App relay sponsors fees AND has `features: 'all'` so it can recover
    // from InsufficientBalance via autoSwap.
    appServer = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'App Sponsor',
          url: 'https://app.example.com',
        },
      }).listener,
    )

    // Wallet relay forwards to the app relay; also has features:'all' so its
    // own fill() can detect upstream `capabilities.error` as InsufficientBalance.
    walletServer = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        internal_allowUnsafeUrls: true,
        transports: { [chain.id]: http() },
      }).listener,
    )

    client = getClient({ transport: http(walletServer.url) })
  })

  afterAll(() => {
    appServer.close()
    walletServer.close()
  })

  test('behavior: autoSwap recovers when external feePayer surfaces InsufficientBalance', async () => {
    const sender = accounts[6]!

    // Token pair + DEX liquidity. Use alphaUsd as the quote token so the
    // relay can swap alphaUsd → base to cover the deficit.
    const rpc = getClient({ account: accounts[0]! })
    const { token: base } = await Actions.token.createSync(rpc, {
      name: 'External Swap Base',
      symbol: 'EXTBASE',
      currency: 'USD',
      quoteToken: addresses.alphaUsd,
    })
    await sendTransactionSync(rpc, {
      calls: [
        Actions.token.grantRoles.call({ token: base, role: 'issuer', to: rpc.account!.address }),
        Actions.token.mint.call({
          token: base,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.mint.call({
          token: addresses.alphaUsd,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: base,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: addresses.alphaUsd,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
      ],
    })
    await Actions.dex.createPairSync(rpc, { base })
    await Actions.dex.placeSync(rpc, {
      token: base,
      amount: parseUnits('500', 6),
      type: 'sell',
      tick: Tick.fromPrice('1.001'),
    })

    // Give sender alphaUsd (fee + swap source) but NO base tokens.
    await Actions.token.mintSync(rpc, {
      token: addresses.alphaUsd,
      amount: parseUnits('1000', 6),
      to: sender.address,
    })
    await sendTransactionSync(getClient({ account: sender }), {
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    // Sender attempts to transfer base via the wallet relay, which forwards
    // to the app relay. The app relay returns 200 with capabilities.error =
    // InsufficientBalance and a stub tx; the wallet relay must convert that
    // into a synthetic throw so its own fill() autoSwap branch can recover.
    const transferAmount = parseUnits('5', 6)
    const result = await fillTransaction(client, {
      account: sender.address,
      ...Actions.token.transfer.call({
        token: base,
        to: accounts[7]!.address,
        amount: transferAmount,
      }),
      feePayer: appServer.url as never,
    })

    const { transaction, capabilities } = result

    // Tx is filled with the swap calls prepended (approve + buy + transfer).
    expect(transaction.calls).toHaveLength(3)
    expect(transaction.feePayerSignature).toBeDefined()

    // autoSwap metadata is surfaced.
    expect(capabilities?.autoSwap?.slippage).toBe(0.05)
    expect(capabilities?.autoSwap?.maxIn.symbol).toBe('AlphaUSD')
    expect(capabilities?.autoSwap?.minOut.symbol).toBe('EXTBASE')
    expect(capabilities?.autoSwap?.minOut.formatted).toBe('5')
  })

  test('behavior: autoSwap reads the shortfall balance from the chain, not the feePayer URL', async () => {
    // A sponsor service that only fills and signs, without swapping: every other method fails.
    const sponsor = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'Signing Only',
          url: 'https://app.example.com',
        },
      }).listener,
    )
    const signingOnly = await createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const body = Buffer.concat(chunks).toString()
      const { id, method } = JSON.parse(body) as { id: number; method: string }
      if (method === 'eth_call') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: { code: -32601, message: 'method not found' },
            id,
            jsonrpc: '2.0',
          }),
        )
        return
      }
      const upstream = await fetch(sponsor.url, {
        body,
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      response.writeHead(upstream.status, { 'content-type': 'application/json' })
      response.end(await upstream.text())
    })

    try {
      const sender = accounts[17]!
      const rpc = getClient({ account: accounts[0]! })
      const { token: base } = await Actions.token.createSync(rpc, {
        name: 'Signing Only Base',
        symbol: 'SIGNBASE',
        currency: 'USD',
        quoteToken: addresses.alphaUsd,
      })
      await sendTransactionSync(rpc, {
        calls: [
          Actions.token.grantRoles.call({ token: base, role: 'issuer', to: rpc.account!.address }),
          Actions.token.mint.call({
            token: base,
            to: rpc.account!.address,
            amount: parseUnits('10000', 6),
          }),
          Actions.token.approve.call({
            token: base,
            spender: Addresses.stablecoinDex,
            amount: parseUnits('10000', 6),
          }),
        ],
      })
      await Actions.dex.createPairSync(rpc, { base })
      await Actions.dex.placeSync(rpc, {
        token: base,
        amount: parseUnits('500', 6),
        type: 'sell',
        tick: Tick.fromPrice('1.001'),
      })
      await Actions.token.mintSync(rpc, {
        token: addresses.alphaUsd,
        amount: parseUnits('1000', 6),
        to: sender.address,
      })
      await Actions.token.mintSync(rpc, {
        token: base,
        amount: parseUnits('2', 6),
        to: sender.address,
      })
      await sendTransactionSync(getClient({ account: sender }), {
        feeToken: addresses.alphaUsd,
        calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
        throwOnReceiptRevert: true,
      })

      const { capabilities, transaction } = await fillTransaction(client, {
        account: sender.address,
        ...Actions.token.transfer.call({
          token: base,
          to: accounts[7]!.address,
          amount: parseUnits('7', 6),
        }),
        feePayer: signingOnly.url as never,
      })

      expect(transaction.calls).toHaveLength(3) // approve + swap + transfer
      expect(capabilities?.autoSwap?.minOut.formatted).toBe('5')
    } finally {
      signingOnly.close()
      sponsor.close()
    }
  })
})

describe('behavior: app-provided feePayer URL bypasses wallet validate', () => {
  let appServer: Server
  let walletServer: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    // App relay is the authoritative sponsor — it has its own fee payer
    // account and signs sponsored transactions.
    appServer = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'App Sponsor',
          url: 'https://app.example.com',
        },
      }).listener,
    )

    // Wallet relay has its own fee payer with a `validate` that ALWAYS
    // rejects. This guards the wallet's own fee payer; it must NOT gate
    // sponsorship when the dapp supplies its own external feePayer URL.
    walletServer = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        internal_allowUnsafeUrls: true,
        transports: { [chain.id]: http() },
        feePayer: {
          account: accounts[1]!,
          name: 'Wallet Sponsor',
          validate: () => false,
        },
      }).listener,
    )

    client = getClient({ transport: http(walletServer.url) })
  })

  afterAll(() => {
    appServer.close()
    walletServer.close()
  })

  test('behavior: external feePayer URL is sponsored even when wallet validate rejects', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: appServer.url as never,
    })

    expect(result.transaction.feePayerSignature).toBeDefined()
    expect(result.transaction.maxFeePerGas).toBeDefined()
    expect(result.transaction.maxFeePerGas).not.toBe(0n)
    expect(result.capabilities?.sponsored).toBe(true)
    expect(result.capabilities?.sponsor?.name).toBe('App Sponsor')

    // The app's fee payer pays, not the wallet's.
    const signed = await userAccount.signTransaction(result.transaction as never)
    const receipt = (await getClient().request({
      method: 'eth_sendRawTransactionSync' as never,
      params: [signed],
    })) as { feePayer?: string | undefined }
    expect(receipt.feePayer).toBe(feePayerAccount.address.toLowerCase())
  })
})

describe('behavior: app-provided feePayer URL that does not sign', () => {
  let appServer: Server
  let walletServer: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    // App relay without a fee payer: it fills but never signs as fee payer.
    appServer = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
      }).listener,
    )

    // The wallet's own fee payer rejects every request, so it must not sign the app's fill either.
    walletServer = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        internal_allowUnsafeUrls: true,
        transports: { [chain.id]: http() },
        feePayer: {
          account: accounts[1]!,
          name: 'Wallet Sponsor',
          validate: () => false,
        },
      }).listener,
    )

    client = getClient({ transport: http(walletServer.url) })
  })

  afterAll(() => {
    appServer.close()
    walletServer.close()
  })

  test('behavior: refuses instead of signing with the wallet fee payer', async () => {
    // Before the fix the wallet relay signed the app's unsigned fill with its own fee payer.
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feePayer: appServer.url as never,
    }).then(
      ({ transaction }) => ({ feePayerSignature: transaction.feePayerSignature !== undefined }),
      (error: BaseError) => error.name,
    )

    expect(result).toMatchInlineSnapshot(`"TransactionExecutionError"`)
  })
})

describe('behavior: chainId path parameter', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
      }).listener,
    )
    client = getClient({ transport: http(`${server.url}/${chain.id}`) })
  })

  afterAll(() => {
    server.close()
  })

  test('default: proxies RPC methods via /:chainId path', async () => {
    const chainId = await client.request({ method: 'eth_chainId' })
    expect(Number(chainId)).toMatchInlineSnapshot(`${chain.id}`)
  })

  test('behavior: fills transaction via /:chainId path', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(transaction.gas).toBeDefined()
    expect(transaction.nonce).toBeDefined()
  })

  test('behavior: handles batch requests via /:chainId path', async () => {
    const response = await fetch(`${server.url}/${chain.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'eth_chainId', params: [] },
      ]),
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { id: number; result: string }[]
    expect(body).toHaveLength(2)
    expect(Number(body[0]!.result)).toBe(chain.id)
    expect(Number(body[1]!.result)).toBe(chain.id)
  })
})

describe('behavior: capabilities', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('default: returns fee and sponsored info', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })
    const meta = result.capabilities

    expect(meta?.fee).toBeDefined()
    expect(meta?.fee?.decimals).toBe(6)
    expect(meta?.fee?.symbol).toBe('AlphaUSD')
    expect(meta?.sponsored).toBe(false)
  })

  test('behavior: token transfer produces balance diffs', async () => {
    const sender = accounts[6]!
    const recipient = accounts[7]!
    const token = addresses.alphaUsd

    // Mint tokens to sender (enough for transfer + fee).
    const rpc = getClient()
    await Actions.token.mintSync(rpc, {
      account: accounts[0]!,
      token,
      amount: 1_000_000n,
      to: sender.address,
    })
    // Set fee token so relay doesn't need pathUSD balance.
    await sendTransactionSync(rpc, {
      account: sender,
      feeToken: token,
      calls: [Actions.fee.setUserToken.call({ token })],
      throwOnReceiptRevert: true,
    })

    const { data, to: callTo } = Actions.token.transfer.call({
      token,
      to: recipient.address,
      amount: 100n,
    })
    const result = await fillTransaction(client, {
      account: sender.address,
      to: callTo,
      data,
    })

    const meta = result.capabilities
    const senderDiffs = findDiffs(meta?.balanceDiffs, sender.address)!
    const tokenDiff = senderDiffs.find((d) => d.address.toLowerCase() === token.toLowerCase())!
    expect(tokenDiff.decimals).toBe(6)
    expect(tokenDiff.direction).toBe('outgoing')
    expect(tokenDiff.formatted).toBe('0.0001')
    expect(tokenDiff.symbol).toBe('AlphaUSD')
    expect(tokenDiff.value).toBe('0x64')
  })

  test('behavior: resolves direct virtual-address targets', async () => {
    const virtualAddress = VirtualAddress.from({
      masterId: '0xffffffff',
      userTag: '0x000000000001',
    })

    const result = await fillTransaction(client, {
      account: userAccount.address,
      to: virtualAddress,
    })

    expect(virtualAddresses(result.capabilities)).toMatchInlineSnapshot(`
{
  "0xfffffffffdfdfdfdfdfdfdfdfdfd000000000001": null,
}
    `)
  })

  test('behavior: resolves TIP-20 memo transfer virtual-address recipients', async () => {
    const virtualAddress = VirtualAddress.from({
      masterId: '0xfffffffe',
      userTag: '0x000000000002',
    })

    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [
        Actions.token.transfer.call({
          amount: 1n,
          memo: '0x01',
          to: virtualAddress,
          token: addresses.alphaUsd,
        }),
      ],
      capabilities: { errors: true },
    })

    expect(virtualAddresses(result.capabilities)).toMatchInlineSnapshot(`
{
  "0xfffffffefdfdfdfdfdfdfdfdfdfd000000000002": null,
}
    `)
  })

  test('behavior: approve + dex swap + transfer produces balance diffs', async () => {
    const sender = accounts[8]!
    const recipient = accounts[7]!

    // Set up token pair + DEX liquidity.
    const rpc = getClient({ account: accounts[0]! })
    const { token: quote } = await Actions.token.createSync(rpc, {
      name: 'Test Quote',
      symbol: 'TQUOTE',
      currency: 'USD',
    })
    const { token: base } = await Actions.token.createSync(rpc, {
      name: 'Test Base',
      symbol: 'TBASE',
      currency: 'USD',
      quoteToken: quote,
    })
    await sendTransactionSync(rpc, {
      calls: [
        Actions.token.grantRoles.call({ token: base, role: 'issuer', to: rpc.account!.address }),
        Actions.token.grantRoles.call({ token: quote, role: 'issuer', to: rpc.account!.address }),
        Actions.token.mint.call({
          token: base,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.mint.call({
          token: quote,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: base,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: quote,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
      ],
    })
    await Actions.dex.createPairSync(rpc, { base })
    await Actions.dex.placeSync(rpc, {
      token: base,
      amount: parseUnits('500', 6),
      type: 'sell',
      tick: Tick.fromPrice('1.001'),
    })

    // Fund sender with quote tokens + fee tokens.
    await Actions.token.mintSync(rpc, {
      token: quote,
      amount: parseUnits('1000', 6),
      to: sender.address,
    })
    await Actions.token.mintSync(rpc, {
      token: addresses.alphaUsd,
      amount: parseUnits('1000', 6),
      to: sender.address,
    })
    await sendTransactionSync(getClient({ account: sender }), {
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    const buyAmount = parseUnits('10', 6)
    const result = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.approve.call({
          token: quote,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('100', 6),
        }),
        Actions.dex.buy.call({
          tokenIn: quote,
          tokenOut: base,
          amountOut: buyAmount,
          maxAmountIn: parseUnits('100', 6),
        }),
        Actions.token.transfer.call({
          token: base,
          to: recipient.address,
          amount: buyAmount,
        }),
      ],
    })
    const meta = result.capabilities

    const diffs = findDiffs(meta?.balanceDiffs, sender.address)!
    expect(result.transaction.feeToken).toMatchInlineSnapshot(
      `"0x20c0000000000000000000000000000000000001"`,
    )
    expect(diffs).toHaveLength(1)

    const quoteDiff = diffs[0]!
    expect(quoteDiff.address.toLowerCase()).toBe(quote.toLowerCase())
    expect(quoteDiff.direction).toBe('outgoing')
    expect(quoteDiff.symbol).toBe('TQUOTE')
    expect(quoteDiff.name).toBe('Test Quote')
    expect(quoteDiff.decimals).toBe(6)
    // No base diff — bought and immediately transferred out (net zero).
    expect(diffs.find((d) => d.address.toLowerCase() === base.toLowerCase())).toBeUndefined()
  })

  test('behavior: approval covered by transfer is suppressed', async () => {
    const sender = accounts[6]!
    const recipient = accounts[7]!
    const token = addresses.alphaUsd

    // approve(100) + transfer(100) to same spender → approval fully covered.
    const result = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.approve.call({
          token,
          spender: recipient.address,
          amount: 100n,
        }),
        Actions.token.transfer.call({
          token,
          to: recipient.address,
          amount: 100n,
        }),
      ],
    })
    const meta = result.capabilities

    const diffs = findDiffs(meta?.balanceDiffs, sender.address)!
    const tokenDiff = diffs.find((d) => d.address.toLowerCase() === token.toLowerCase())!
    // Only the transfer shows — approval is fully covered.
    expect(tokenDiff.value).toBe('0x64')
    expect(tokenDiff.direction).toBe('outgoing')
  })

  test('behavior: uncovered approval shows as outgoing', async () => {
    const sender = accounts[6]!
    const spender = accounts[7]!
    const token = addresses.alphaUsd

    // approve(200) + transfer(50) to same spender → 150 uncovered approval.
    const result = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.approve.call({
          token,
          spender: spender.address,
          amount: 200n,
        }),
        Actions.token.transfer.call({
          token,
          to: spender.address,
          amount: 50n,
        }),
      ],
    })
    const meta = result.capabilities

    const diffs = findDiffs(meta?.balanceDiffs, sender.address)!
    const tokenDiff = diffs.find((d) => d.address.toLowerCase() === token.toLowerCase())!
    // transfer(50) + uncovered approval(150) = 200 outgoing.
    expect(tokenDiff.value).toBe('0xc8')
    expect(tokenDiff.direction).toBe('outgoing')
  })
})

describe('behavior: AMM resolution', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('behavior: prepends swap calls on InsufficientBalance', async () => {
    const sender = accounts[4]!

    // Set up token pair + DEX liquidity.
    // Use alphaUsd as the quote token so the relay can swap alphaUsd → base.
    const rpc = getClient({ account: accounts[0]! })
    const { token: base } = await Actions.token.createSync(rpc, {
      name: 'Swap Base',
      symbol: 'SWBASE',
      currency: 'USD',
      quoteToken: addresses.alphaUsd,
    })
    await sendTransactionSync(rpc, {
      calls: [
        Actions.token.grantRoles.call({ token: base, role: 'issuer', to: rpc.account!.address }),
        Actions.token.mint.call({
          token: base,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.mint.call({
          token: addresses.alphaUsd,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: base,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: addresses.alphaUsd,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
      ],
    })
    await Actions.dex.createPairSync(rpc, { base })
    await Actions.dex.placeSync(rpc, {
      token: base,
      amount: parseUnits('500', 6),
      type: 'sell',
      tick: Tick.fromPrice('1.001'),
    })

    // Give sender alphaUsd (fee token) but NO base tokens.
    await Actions.token.mintSync(rpc, {
      token: addresses.alphaUsd,
      amount: parseUnits('1000', 6),
      to: sender.address,
    })
    await sendTransactionSync(getClient({ account: sender }), {
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    // Sender tries to transfer base tokens they don't have.
    // Relay should detect InsufficientBalance, swap alphaUsd → base via DEX, and retry.
    const transferAmount = parseUnits('5', 6)
    const result = await fillTransaction(client, {
      account: sender.address,
      ...Actions.token.transfer.call({
        token: base,
        to: accounts[7]!.address,
        amount: transferAmount,
      }),
    })

    // Should succeed — relay auto-swapped quote → base.
    const { transaction, capabilities } = result
    expect(transaction.gas).toBeDefined()
    expect(transaction.nonce).toBeDefined()
    expect(transaction.feeToken).toBe(addresses.alphaUsd)
    expect(transaction.calls).toHaveLength(3) // approve + swap + transfer

    const m = capabilities
    expect(m?.sponsored).toBe(false)
    expect(m?.fee?.decimals).toBe(6)
    expect(m?.fee?.symbol).toBe('AlphaUSD')

    // Balance diffs exclude swap tokens — only the user's transfer shows.
    const diffs = findDiffs(m?.balanceDiffs, sender.address)!
    expect(diffs).toHaveLength(1)
    expect(diffs[0]!.direction).toBe('outgoing')
    expect(diffs[0]!.formatted).toBe('5')
    expect(diffs[0]!.symbol).toBe('SWBASE')
    expect(diffs[0]!.address.toLowerCase()).toBe(base.toLowerCase())

    // autoSwap reports the injected AMM swap.
    expect(m?.autoSwap?.slippage).toBe(0.05)
    expect(m?.autoSwap?.maxIn.formatted).toBe('5.25')
    expect(m?.autoSwap?.maxIn.symbol).toBe('AlphaUSD')
    expect(m?.autoSwap?.maxIn.token.toLowerCase()).toBe(addresses.alphaUsd.toLowerCase())
    expect(m?.autoSwap?.minOut.formatted).toBe('5')
    expect(m?.autoSwap?.minOut.symbol).toBe('SWBASE')
    expect(m?.autoSwap?.minOut.token.toLowerCase()).toBe(base.toLowerCase())
  })

  test('behavior: custom slippage is applied to autoSwap', async () => {
    const sender = accounts[2]!

    // Set up token pair + DEX liquidity.
    const rpc = getClient({ account: accounts[0]! })
    const { token: base } = await Actions.token.createSync(rpc, {
      name: 'Slippage Base',
      symbol: 'SLPBASE',
      currency: 'USD',
      quoteToken: addresses.alphaUsd,
    })
    await sendTransactionSync(rpc, {
      calls: [
        Actions.token.grantRoles.call({ token: base, role: 'issuer', to: rpc.account!.address }),
        Actions.token.mint.call({
          token: base,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.mint.call({
          token: addresses.alphaUsd,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: base,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: addresses.alphaUsd,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
      ],
    })
    await Actions.dex.createPairSync(rpc, { base })
    await Actions.dex.placeSync(rpc, {
      token: base,
      amount: parseUnits('500', 6),
      type: 'sell',
      tick: Tick.fromPrice('1.001'),
    })

    // Give sender alphaUsd but NO base tokens.
    await Actions.token.mintSync(rpc, {
      token: addresses.alphaUsd,
      amount: parseUnits('1000', 6),
      to: sender.address,
    })
    await sendTransactionSync(getClient({ account: sender }), {
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    // Create relay with custom 2% slippage.
    const customServer = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
        autoSwap: { slippage: 0.02 },
      }).listener,
    )
    const customClient = getClient({ transport: http(customServer.url) })

    const result = await fillTransaction(customClient, {
      account: sender.address,
      ...Actions.token.transfer.call({
        token: base,
        to: accounts[7]!.address,
        amount: parseUnits('10', 6),
      }),
    })
    customServer.close()

    const m = result.capabilities
    expect(m?.autoSwap?.slippage).toBe(0.02)
    // 10 + 2% = 10.2
    expect(m?.autoSwap?.maxIn.formatted).toBe('10.2')
    expect(m?.autoSwap?.minOut.formatted).toBe('10')
  })

  test('behavior: autoSwap disabled throws InsufficientBalance instead of swapping', async () => {
    const sender = accounts[3]!

    // Set up token pair + DEX liquidity.
    const rpc = getClient({ account: accounts[0]! })
    const { token: base } = await Actions.token.createSync(rpc, {
      name: 'No Swap Base',
      symbol: 'NSWBASE',
      currency: 'USD',
      quoteToken: addresses.alphaUsd,
    })
    await sendTransactionSync(rpc, {
      calls: [
        Actions.token.grantRoles.call({ token: base, role: 'issuer', to: rpc.account!.address }),
        Actions.token.mint.call({
          token: base,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token: base,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
      ],
    })
    await Actions.dex.createPairSync(rpc, { base })
    await Actions.dex.placeSync(rpc, {
      token: base,
      amount: parseUnits('500', 6),
      type: 'sell',
      tick: Tick.fromPrice('1.001'),
    })

    // Give sender alphaUsd but NO base tokens.
    await Actions.token.mintSync(rpc, {
      token: addresses.alphaUsd,
      amount: parseUnits('1000', 6),
      to: sender.address,
    })
    await sendTransactionSync(getClient({ account: sender }), {
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    // Create relay with autoSwap disabled.
    const customServer = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
        autoSwap: false,
      }).listener,
    )
    const customClient = getClient({ transport: http(customServer.url) })

    // Should return error capability instead of auto-swapping.
    const result = await fillTransaction(customClient, {
      account: sender.address,
      calls: [
        Actions.token.transfer.call({
          token: base,
          to: accounts[7]!.address,
          amount: parseUnits('5', 6),
        }),
      ],
      capabilities: { errors: true },
    })
    const error = result.capabilities?.error
    expect({ ...error, data: undefined }).toMatchInlineSnapshot(`
    	{
    	  "abiItem": {
    	    "inputs": [
    	      {
    	        "name": "available",
    	        "type": "uint256",
    	      },
    	      {
    	        "name": "required",
    	        "type": "uint256",
    	      },
    	      {
    	        "name": "token",
    	        "type": "address",
    	      },
    	    ],
    	    "name": "InsufficientBalance",
    	    "type": "error",
    	  },
    	  "data": undefined,
    	  "errorName": "InsufficientBalance",
    	  "message": "Insufficient balance. Required: 5000000, available: 0.",
    	}
    `)
    customServer.close()
  })
})

/** Creation code of the balance gate `deployBalanceGate` describes, without its constructor arguments. */
const balanceGateBytecode =
  '0x60c060405234801561000f575f5ffd5b506040516101f73803806101f783398101604081905261002e91610044565b6001600160a01b0390911660805260a05261007b565b5f5f60408385031215610055575f5ffd5b82516001600160a01b038116811461006b575f5ffd5b6020939093015192949293505050565b60805160a0516101506100a75f395f8181609c015260d801525f81816027015261010601526101505ff3fe608060405234801561000f575f5ffd5b506040516370a0823160e01b81523360048201525f907f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316906370a0823190602401602060405180830381865afa158015610074573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906100989190610139565b90507f00000000000000000000000000000000000000000000000000000000000000008110156101375760405163832f98b560e01b8152600481018290527f000000000000000000000000000000000000000000000000000000000000000060248201526001600160a01b037f000000000000000000000000000000000000000000000000000000000000000016604482015260640160405180910390fd5b005b5f60208284031215610149575f5ffd5b505191905056'

describe('behavior: AMM resolution of a reported shortfall', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  /** Creates a token the sender can buy with alphaUsd, and gives the sender `balance` of it. */
  async function setup(options: { balance: bigint; sender: Account.RootAccount; symbol: string }) {
    const { balance, sender, symbol } = options
    const rpc = getClient({ account: accounts[0]! })
    const { token } = await Actions.token.createSync(rpc, {
      currency: 'USD',
      name: symbol,
      quoteToken: addresses.alphaUsd,
      symbol,
    })
    await sendTransactionSync(rpc, {
      calls: [
        Actions.token.grantRoles.call({ token, role: 'issuer', to: rpc.account!.address }),
        Actions.token.mint.call({
          token,
          to: rpc.account!.address,
          amount: parseUnits('10000', 6),
        }),
        Actions.token.approve.call({
          token,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('10000', 6),
        }),
      ],
    })
    await Actions.dex.createPairSync(rpc, { base: token })
    await Actions.dex.placeSync(rpc, {
      token,
      amount: parseUnits('5000', 6),
      type: 'sell',
      tick: Tick.fromPrice('1.001'),
    })

    await Actions.token.mintSync(rpc, {
      token: addresses.alphaUsd,
      amount: parseUnits('10000', 6),
      to: sender.address,
    })
    if (balance > 0n)
      await Actions.token.mintSync(rpc, { token, amount: balance, to: sender.address })
    await sendTransactionSync(getClient({ account: sender }), {
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    return token
  }

  /**
   * Deploys a contract whose every call reverts with TIP-20's `InsufficientBalance` until the
   * caller holds `required` of `token`, and then succeeds:
   *
   * ```solidity
   * fallback() external {
   *     uint256 available = IBalance(token).balanceOf(msg.sender);
   *     if (available < required) revert InsufficientBalance(available, required, token);
   * }
   * ```
   */
  async function deployBalanceGate(options: { required: bigint; token: Address }) {
    const receipt = await sendTransactionSync(getClient({ account: accounts[0]! }), {
      calls: [
        {
          data: concat([
            balanceGateBytecode,
            encodeAbiParameters(
              [{ type: 'address' }, { type: 'uint256' }],
              [options.token, options.required],
            ),
          ]),
        },
      ],
      throwOnReceiptRevert: true,
    })
    return receipt.contractAddress!
  }

  test('behavior: swaps only the missing amount of a partly covered transfer', async () => {
    const sender = accounts[14]!
    const token = await setup({ balance: parseUnits('2', 6), sender, symbol: 'PARTBASE' })

    const { capabilities, transaction } = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.transfer.call({ token, to: recipient.address, amount: parseUnits('7', 6) }),
      ],
    })

    expect(transaction.calls).toHaveLength(3) // approve + swap + transfer
    expect(capabilities?.autoSwap?.minOut.formatted).toBe('5')
    expect(capabilities?.autoSwap?.minOut.token.toLowerCase()).toBe(token.toLowerCase())
  })

  test('behavior: does not swap for an InsufficientBalance revert of another contract', async () => {
    const sender = accounts[15]!
    const token = await setup({ balance: 0n, sender, symbol: 'FORGEBASE' })
    const gate = await deployBalanceGate({ required: parseUnits('1000', 6), token })

    const { capabilities, transaction } = await fillTransaction(client, {
      account: sender.address,
      calls: [{ to: gate, data: '0x' }],
      capabilities: { errors: true },
    })

    expect(capabilities?.autoSwap).toBeUndefined()
    expect(capabilities?.error?.errorName).toBe('InsufficientBalance')
    expect(transaction.calls ?? []).toHaveLength(0)
  })

  test('behavior: does not swap for a revert beside a transfer it does not match', async () => {
    const sender = accounts[16]!
    const token = await setup({ balance: 0n, sender, symbol: 'PAIRBASE' })
    const gate = await deployBalanceGate({ required: parseUnits('1000', 6), token })

    const { capabilities } = await fillTransaction(client, {
      account: sender.address,
      calls: [
        { to: gate, data: '0x' },
        Actions.token.transfer.call({ token, to: recipient.address, amount: parseUnits('5', 6) }),
      ],
      capabilities: { errors: true },
    })

    expect(capabilities?.autoSwap).toBeUndefined()
    expect(capabilities?.error?.errorName).toBe('InsufficientBalance')
  })
})

describe('behavior: conditional sponsoring', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    // Fund accounts[3] with alphaUsd so transfers succeed.
    const rpc = getClient()
    await Actions.token.mintSync(rpc, {
      account: accounts[0]!,
      token: addresses.alphaUsd,
      amount: parseUnits('100', 6),
      to: accounts[3]!.address,
    })
    await sendTransactionSync(rpc, {
      account: accounts[3]!,
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    server = await createServer(
      relay({
        chains: [chain],
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'Test Sponsor',
          url: 'https://test.com',
          validate: (request) => request.from?.toLowerCase() !== accounts[3]!.address.toLowerCase(),
        },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('behavior: approved tx is sponsored and can be broadcast', async () => {
    const { transaction } = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })
    expect(transaction.feePayerSignature).toBeDefined()

    const signed = await userAccount.signTransaction(transaction as never)
    const receipt = (await getClient().request({
      method: 'eth_sendRawTransactionSync' as never,
      params: [signed],
    })) as { feePayer?: string | undefined }

    expect(receipt.feePayer).toBe(feePayerAccount.address.toLowerCase())
  })

  test('behavior: rejected tx is not sponsored and can be self-paid', async () => {
    const sender = accounts[3]!
    const result = await fillTransaction(client, {
      account: sender.address,
      calls: [transferCall()],
    })
    expect(result.transaction.feePayerSignature).toBeUndefined()

    const meta = result.capabilities
    expect(meta?.sponsored).toBe(false)
    expect(meta?.sponsor).toBeUndefined()

    const serialized = (await Transaction.serialize(result.transaction as never)) as `0x76${string}`
    const envelope = TxEnvelopeTempo.deserialize(serialized)
    const signature = await sender.sign({
      hash: TxEnvelopeTempo.getSignPayload(envelope),
    })
    const signed = TxEnvelopeTempo.serialize(envelope, {
      signature: SignatureEnvelope.from(signature),
    })
    const receipt = (await getClient().request({
      method: 'eth_sendRawTransactionSync' as never,
      params: [signed],
    })) as { feePayer?: string | undefined }

    // Sender pays their own fee — no external fee payer.
    expect(receipt.feePayer).not.toBe(feePayerAccount.address.toLowerCase())
  })
})

describe('behavior: path A — guaranteed sponsorship (no validate)', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>
  let requests: RpcRequest.RpcRequest[] = []

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        resolveTokens: () => localnetTokens,
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'Path A Sponsor',
        },
        onRequest: async (request) => {
          requests.push(request)
        },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  afterEach(() => {
    requests = []
  })

  test('behavior: skips fee token resolution and sponsors', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(result.transaction.feePayerSignature).toBeDefined()
    expect(result.capabilities?.sponsored).toBe(true)
    expect(result.capabilities?.sponsor?.name).toBe('Path A Sponsor')
    // Only one fill request — no fee token resolution round-trip.
    expect(requests.filter((r) => r.method === 'eth_fillTransaction')).toHaveLength(1)
  })

  test('behavior: returns fee even when no feeToken in request', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(result.capabilities?.fee).toBeDefined()
    expect(result.capabilities?.fee?.decimals).toBeTypeOf('number')
    expect(result.capabilities?.fee?.symbol).toBeTypeOf('string')
    expect(result.capabilities?.fee?.formatted).toBeTypeOf('string')
  })

  test('behavior: simulate and sign run concurrently with fill', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    // All capabilities are present despite parallel execution.
    expect(result.transaction.feePayerSignature).toBeDefined()
    expect(result.capabilities?.sponsored).toBe(true)
  })

  test('behavior: defaults feeToken to chain default when caller omits it', async () => {
    // Without the default, the broadcast envelope has no feeToken and
    // the chain falls back to the sender's account token, which often
    // lacks FeeAMM liquidity.
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(result.transaction.feeToken?.toLowerCase()).toBe(
      localnetTokens[0]!.address.toLowerCase(),
    )
  })

  test('behavior: preserves caller-supplied feeToken', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
      feeToken: addresses.alphaUsd as Address,
    })

    expect(result.transaction.feeToken?.toLowerCase()).toBe(addresses.alphaUsd.toLowerCase())
  })
})

describe('behavior: path B — conditional sponsorship (validate)', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>
  let requests: RpcRequest.RpcRequest[] = []

  // Reject accounts[3], approve everyone else.
  const rejectedSender = accounts[3]!

  beforeAll(async () => {
    const rpc = getClient()
    await Actions.token.mintSync(rpc, {
      account: accounts[0]!,
      token: addresses.alphaUsd,
      amount: parseUnits('100', 6),
      to: rejectedSender.address,
    })
    await sendTransactionSync(rpc, {
      account: rejectedSender,
      feeToken: addresses.alphaUsd,
      calls: [Actions.fee.setUserToken.call({ token: addresses.alphaUsd })],
      throwOnReceiptRevert: true,
    })

    server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
        feePayer: {
          account: feePayerAccount,
          name: 'Path B Sponsor',
          validate: (request) =>
            request.from?.toLowerCase() !== rejectedSender.address.toLowerCase(),
        },
        onRequest: async (request) => {
          requests.push(request)
        },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  afterEach(() => {
    requests = []
  })

  test('behavior: approved sender gets sponsorship with parallel fills', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(result.transaction.feePayerSignature).toBeDefined()
    expect(result.capabilities?.sponsored).toBe(true)
    expect(result.capabilities?.sponsor?.name).toBe('Path B Sponsor')
  })

  test('behavior: rejected sender gets unsponsored tx from parallel fill', async () => {
    const result = await fillTransaction(client, {
      account: rejectedSender.address,
      calls: [transferCall()],
    })

    expect(result.transaction.feePayerSignature).toBeUndefined()
    expect(result.capabilities?.sponsored).toBe(false)
    expect(result.capabilities?.sponsor).toBeUndefined()
  })

  test('behavior: rejected tx can be signed and broadcast by sender', async () => {
    const result = await fillTransaction(client, {
      account: rejectedSender.address,
      calls: [transferCall()],
    })

    const serialized = (await Transaction.serialize(result.transaction as never)) as `0x76${string}`
    const envelope = TxEnvelopeTempo.deserialize(serialized)
    const signature = await rejectedSender.sign({
      hash: TxEnvelopeTempo.getSignPayload(envelope),
    })
    const signed = TxEnvelopeTempo.serialize(envelope, {
      signature: SignatureEnvelope.from(signature),
    })
    const receipt = (await getClient().request({
      method: 'eth_sendRawTransactionSync' as never,
      params: [signed],
    })) as { feePayer?: string | undefined }

    expect(receipt.feePayer).not.toBe(feePayerAccount.address.toLowerCase())
  })
})

describe('behavior: feePayer.precheck', () => {
  /** Relays with a fee payer whose precheck answers `accept`, recording each fill upstream. */
  async function serve(accept: boolean) {
    const upstream = http()({ chain, retryCount: 0 })
    const fills: string[] = []
    const prechecks: unknown[] = []
    let validated = 0
    const server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        feePayer: {
          account: feePayerAccount,
          precheck: (request) => {
            prechecks.push(request)
            return accept
          },
          validate: () => {
            validated++
            return true
          },
        },
        resolveTokens: () => localnetTokens,
        transports: {
          [chain.id]: custom({
            async request({ method, params }) {
              if (method === 'eth_fillTransaction')
                fills.push(
                  (params as { feePayer?: boolean }[])[0]?.feePayer === true
                    ? 'sponsored fill'
                    : 'fill',
                )
              return await upstream.request({ method, params } as never)
            },
          }),
        },
      }).listener,
    )
    return {
      client: getClient({ transport: http(server.url) }),
      server,
      get state() {
        return { fills, prechecks, validated }
      },
    }
  }

  test('behavior: a rejecting precheck fills unsponsored without a sponsored attempt', async () => {
    const handler = await serve(false)
    try {
      const { capabilities, transaction } = await fillTransaction(handler.client, {
        account: userAccount.address,
        calls: [transferCall()],
      })
      expect({
        ...handler.state,
        signed: !!transaction.feePayerSignature,
        sponsored: capabilities?.sponsored,
      }).toMatchInlineSnapshot(`
        {
          "fills": [
            "fill",
          ],
          "prechecks": [
            {
              "chainId": 1337,
              "from": "0x9ac4fDC8e5D72AaADE30F9Ff52D392D60c68A64a",
            },
          ],
          "signed": false,
          "sponsored": false,
          "validated": 0,
        }
      `)
    } finally {
      handler.server.close()
    }
  })

  test('behavior: an accepting precheck still leaves the decision to validate', async () => {
    const handler = await serve(true)
    try {
      const { capabilities, transaction } = await fillTransaction(handler.client, {
        account: userAccount.address,
        calls: [transferCall()],
      })
      expect({
        ...handler.state,
        signed: !!transaction.feePayerSignature,
        sponsored: capabilities?.sponsored,
      }).toMatchInlineSnapshot(`
        {
          "fills": [
            "sponsored fill",
          ],
          "prechecks": [
            {
              "chainId": 1337,
              "from": "0x9ac4fDC8e5D72AaADE30F9Ff52D392D60c68A64a",
            },
          ],
          "signed": true,
          "sponsored": true,
          "validated": 1,
        }
      `)
    } finally {
      handler.server.close()
    }
  })
})

describe('behavior: path C — no sponsorship', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>
  let requests: RpcRequest.RpcRequest[] = []

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        transports: { [chain.id]: http() },
        onRequest: async (request) => {
          requests.push(request)
        },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  afterEach(() => {
    requests = []
  })

  test('behavior: resolves fee token and fills without sponsorship', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    expect(result.transaction.feePayerSignature).toBeUndefined()
    expect(result.capabilities?.sponsored).toBe(false)
    expect(result.capabilities?.fee).toBeDefined()
    // Single fill — no speculative second fill.
    expect(requests.filter((r) => r.method === 'eth_fillTransaction')).toHaveLength(1)
  })

  test('behavior: simulate and autoSwap metadata resolve concurrently', async () => {
    const result = await fillTransaction(client, {
      account: userAccount.address,
      calls: [transferCall()],
    })

    // Capabilities are populated despite parallel execution.
    expect(result.transaction.gas).toBeDefined()
    expect(result.transaction.nonce).toBeDefined()
    expect(result.capabilities?.fee).toBeDefined()
    expect(result.capabilities?.sponsored).toBe(false)
  })
})

describe('behavior: simulation', () => {
  /** Relays through a transport that records each upstream request's start and end. */
  async function serve(
    options: { kv?: Kv.Kv | undefined; tempoSimulate?: boolean | undefined } = {},
  ) {
    const upstream = http()({ chain, retryCount: 0 })
    const events: string[] = []
    const server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        ...(options.kv ? { kv: options.kv } : {}),
        resolveTokens: () => localnetTokens,
        transports: {
          [chain.id]: custom({
            async request({ method, params }) {
              events.push(`start ${method}`)
              try {
                if (method === 'tempo_simulateV1' && options.tempoSimulate === false)
                  throw new MethodNotFoundRpcError(new Error('Method not found'))
                return await upstream.request({ method, params } as never)
              } finally {
                events.push(`end ${method}`)
              }
            },
          }),
        },
      }).listener,
    )
    return { client: getClient({ transport: http(server.url) }), events, server }
  }

  test('behavior: skips tempo_simulateV1 once the node reports it unsupported', async () => {
    const { client, events, server } = await serve({ tempoSimulate: false })
    try {
      const results = []
      for (const _ of [1, 2])
        results.push(
          await fillTransaction(client, { account: userAccount.address, calls: [transferCall()] }),
        )

      expect(events.filter((event) => event === 'start tempo_simulateV1')).toHaveLength(1)
      expect(events.filter((event) => event === 'start eth_simulateV1')).toHaveLength(2)
      for (const result of results)
        expect(findDiffs(result.capabilities?.balanceDiffs, userAccount.address)).toBeDefined()
    } finally {
      server.close()
    }
  })

  test('behavior: records tempo_simulateV1 support, so later lookups hit the store', async () => {
    const store = Kv.memory()
    const lookups: unknown[] = []
    const { client, events, server } = await serve({
      kv: {
        ...store,
        async get(key) {
          const value = await store.get(key)
          if (key.startsWith('simulate.')) lookups.push(value)
          return value as never
        },
      },
    })
    try {
      for (const _ of [1, 2])
        await fillTransaction(client, { account: userAccount.address, calls: [transferCall()] })

      expect({
        lookups,
        probes: events.filter((event) => event === 'start tempo_simulateV1').length,
      }).toMatchInlineSnapshot(`
        {
          "lookups": [
            undefined,
            true,
          ],
          "probes": 2,
        }
      `)
    } finally {
      server.close()
    }
  })

  test('behavior: falls back at once when a method filter refuses tempo_simulateV1', async () => {
    // Public RPCs answer methods outside their allowlist with HTTP 403, which viem retries.
    const methods: string[] = []
    const upstream = http()({ chain, retryCount: 0 })
    const filter = await createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const { id, method, params } = JSON.parse(body)
      methods.push(method)
      res.setHeader('content-type', 'application/json')
      if (method === 'tempo_simulateV1') {
        res.statusCode = 403
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `method not allowed: ${method}` },
          }),
        )
        return
      }
      const result = await upstream.request({ method, params } as never)
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
    const server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        resolveTokens: () => localnetTokens,
        transports: { [chain.id]: viem_http(filter.url) },
      }).listener,
    )
    try {
      const result = await fillTransaction(getClient({ transport: http(server.url) }), {
        account: userAccount.address,
        calls: [transferCall()],
      })

      expect(methods.filter((method) => method === 'tempo_simulateV1')).toHaveLength(1)
      expect(methods.filter((method) => method === 'eth_simulateV1')).toHaveLength(1)
      expect(findDiffs(result.capabilities?.balanceDiffs, userAccount.address)).toBeDefined()
    } finally {
      server.close()
      filter.close()
    }
  })

  test('behavior: simulates the requested calls alongside the fill', async () => {
    const { client, events, server } = await serve()
    try {
      const result = await fillTransaction(client, {
        account: userAccount.address,
        calls: [transferCall()],
      })

      expect(events.indexOf('start tempo_simulateV1')).toBeLessThan(
        events.indexOf('end eth_fillTransaction'),
      )
      expect(events.filter((event) => event === 'start tempo_simulateV1')).toHaveLength(1)
      expect(findDiffs(result.capabilities?.balanceDiffs, userAccount.address)).toBeDefined()
    } finally {
      server.close()
    }
  })
})

describe('behavior: multicall', () => {
  const multicall3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
  const balanceSelector = toFunctionSelector('balanceOf(address)').slice(2)

  /** Relays over `chain_`, recording each `eth_call`'s target and calldata. */
  async function serve(chain_: Chain, tokens: readonly Tokenlist.Token[]) {
    const upstream = http()({ chain, retryCount: 0 })
    const calls: { data: string; to?: string | undefined }[] = []
    const server = await createServer(
      relay({
        chains: [chain_],
        features: 'all',
        resolveTokens: () => tokens,
        transports: {
          [chain.id]: custom({
            async request({ method, params }) {
              if (method === 'eth_call') calls.push((params as { data: string; to?: string }[])[0]!)
              return await upstream.request({ method, params } as never)
            },
          }),
        },
      }).listener,
    )
    return { calls, client: getClient({ transport: http(server.url) }), server }
  }

  test("behavior: batches through the chain's Multicall3 instead of deployless calls", async () => {
    const { calls, client, server } = await serve(
      { ...chain, contracts: { ...chain.contracts, multicall3: { address: multicall3 } } },
      localnetTokens,
    )
    try {
      const { transaction } = await fillTransaction(client, {
        account: userAccount.address,
        calls: [transferCall()],
      })
      expect({
        deployless: calls.filter((call) => !call.to).length,
        feeToken: transaction.feeToken,
        targets: [...new Set(calls.map((call) => call.to))],
      }).toMatchInlineSnapshot(`
        {
          "deployless": 0,
          "feeToken": "0x20c0000000000000000000000000000000000001",
          "targets": [
            "0xcA11bde05977b3631167028862bE2a173976CA11",
          ],
        }
      `)
    } finally {
      server.close()
    }
  })

  test('behavior: reads the balances of a 37-token list in one call', async () => {
    const tokens = [
      ...localnetTokens,
      ...Array.from({ length: 33 }, (_, index) => ({
        address: `0x20c0${(1_000 + index).toString(16).padStart(36, '0')}` as const,
        decimals: 6,
        name: `Token ${index}`,
        symbol: `T${index}`,
      })),
    ]
    const { calls, client, server } = await serve(chain, tokens)
    try {
      await fillTransaction(client, { account: userAccount.address, calls: [transferCall()] })
      expect(
        calls
          .filter((call) => call.data.includes(balanceSelector))
          .map((call) => call.data.split(balanceSelector).length - 1),
      ).toMatchInlineSnapshot(`
        [
          37,
        ]
      `)
    } finally {
      server.close()
    }
  })
})

describe('behavior: cold caches', () => {
  test('behavior: a sponsored fill with a known fee token does not wait for the token list', async () => {
    const list = Promise.withResolvers<void>()
    let loaded = false
    const server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        feePayer: { account: feePayerAccount, feeToken: Addresses.pathUsd, validate: () => true },
        resolveTokens: async () => {
          await list.promise
          loaded = true
          return localnetTokens
        },
        transports: { [chain.id]: http() },
      }).listener,
    )
    try {
      const result = await Promise.race([
        fillTransaction(getClient({ transport: http(server.url) }), {
          account: userAccount.address,
          calls: [transferCall()],
        }),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000)),
      ])
      expect({
        loaded,
        sponsored: result === 'timeout' ? result : result.capabilities?.sponsored,
      }).toMatchInlineSnapshot(`
        {
          "loaded": false,
          "sponsored": true,
        }
      `)
    } finally {
      list.resolve()
      server.close()
    }
  })

  test('behavior: listed tokens the simulation names need no metadata read', async () => {
    const decimalsSelector = toFunctionSelector('decimals()').slice(2)
    const upstream = http()({ chain, retryCount: 0 })
    let reads = 0
    const server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        resolveTokens: () => localnetTokens,
        transports: {
          [chain.id]: custom({
            async request({ method, params }) {
              const data = (params as { data?: string }[] | undefined)?.[0]?.data ?? ''
              if (method === 'eth_call' && data.includes(decimalsSelector)) reads++
              return await upstream.request({ method, params } as never)
            },
          }),
        },
      }).listener,
    )
    try {
      const { capabilities } = await fillTransaction(getClient({ transport: http(server.url) }), {
        account: userAccount.address,
        calls: [transferCall()],
      })
      expect({
        diffs: findDiffs(capabilities?.balanceDiffs, userAccount.address)?.map(
          ({ decimals, symbol }) => ({ decimals, symbol }),
        ),
        fee: { decimals: capabilities?.fee?.decimals, symbol: capabilities?.fee?.symbol },
        reads,
      }).toMatchInlineSnapshot(`
        {
          "diffs": [
            {
              "decimals": 6,
              "symbol": "AlphaUSD",
            },
          ],
          "fee": {
            "decimals": 6,
            "symbol": "AlphaUSD",
          },
          "reads": 0,
        }
      `)
    } finally {
      server.close()
    }
  })
})

describe('behavior: fee token resolution', () => {
  const feeTokenAccount = accounts[0]!
  const preferredToken = addresses.alphaUsd
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    // Fund account with alphaUsd so balance check passes.
    const rpc = getClient()
    await Actions.token.mintSync(rpc, {
      account: feeTokenAccount,
      token: preferredToken,
      amount: 1_000_000n,
      to: feeTokenAccount.address,
    })

    // Set on-chain fee token preference.
    await sendTransactionSync(rpc, {
      account: feeTokenAccount,
      feeToken: preferredToken,
      calls: [Actions.fee.setUserToken.call({ token: preferredToken })],
      throwOnReceiptRevert: true,
    })

    server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        resolveTokens: () => localnetTokens,
        transports: { [chain.id]: http() },
      }).listener,
    )
    client = getClient({ transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('behavior: uses explicitly provided feeToken', async () => {
    const feeToken = '0x20c0000000000000000000000000000000000001'
    const { transaction } = await fillTransaction(client, {
      account: feeTokenAccount.address,
      calls: [transferCall()],
      feeToken,
    })

    expect(transaction.feeToken).toBe(feeToken)
  })

  test('behavior: resolves to onchain user token when it has balance', async () => {
    const { transaction } = await fillTransaction(client, {
      account: feeTokenAccount.address,
      calls: [transferCall()],
    })

    expect(transaction.feeToken).toBe(preferredToken)
  })

  test('behavior: skips highest-balance token until its fee pool has liquidity', async () => {
    // Create a fresh TIP20 token "betaUsd" so we can test highest-balance
    // selection without depending on a pre-deployed second token.
    const freshAccount = accounts[5]!
    const rpc = getClient({ account: accounts[0]! })
    const { token: betaUsd } = await Actions.token.createSync(rpc, {
      name: 'BetaUSD',
      symbol: 'BetaUSD',
      currency: 'USD',
      quoteToken: addresses.alphaUsd,
    })
    await sendTransactionSync(rpc, {
      calls: [
        Actions.token.grantRoles.call({
          token: betaUsd,
          role: 'issuer',
          to: rpc.account!.address,
        }),
        // Mint different amounts of two tokens to a fresh account. Amounts
        // must be large enough to cover gas, otherwise autoSwap fires.
        Actions.token.mint.call({
          token: addresses.alphaUsd,
          amount: parseUnits('100', 6),
          to: freshAccount.address,
        }),
        Actions.token.mint.call({
          token: betaUsd,
          amount: parseUnits('500', 6),
          to: freshAccount.address,
        }),
      ],
    })

    // Spin up a relay whose tokenlist includes the freshly created betaUsd
    // alongside the localnet defaults so the highest-balance resolver can
    // see both.
    const customServer = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        resolveTokens: () => [
          ...localnetTokens,
          { address: betaUsd, decimals: 6, name: 'BetaUSD', symbol: 'BetaUSD' },
        ],
        transports: { [chain.id]: http() },
      }).listener,
    )
    const customClient = getClient({ transport: http(customServer.url) })

    const { transaction } = await fillTransaction(customClient, {
      account: freshAccount.address,
      calls: [transferCall()],
    })
    // betaUsd has the larger balance but no fee pool yet.
    expect(transaction.feeToken?.toLowerCase()).toBe(addresses.alphaUsd.toLowerCase())

    await Actions.amm.mintSync(rpc, {
      account: accounts[0]!,
      feeToken: Addresses.pathUsd,
      userTokenAddress: betaUsd,
      validatorTokenAddress: Addresses.pathUsd,
      validatorTokenAmount: parseUnits('1', 6),
      to: accounts[0]!.address,
    })
    const funded = await fillTransaction(customClient, {
      account: freshAccount.address,
      calls: [transferCall()],
    })
    customServer.close()
    expect(funded.transaction.feeToken?.toLowerCase()).toBe(betaUsd.toLowerCase())
  })

  test('behavior: falls back to pathUSD when no preference or balances', async () => {
    const freshAccount = accounts[10]!
    const { transaction } = await fillTransaction(client, {
      account: freshAccount.address,
      calls: [
        Actions.token.transfer.call({
          token: addresses.alphaUsd,
          to: freshAccount.address,
          amount: 0n,
        }),
      ],
    })

    expect(transaction.feeToken).toBeUndefined()
  })
})

describe('behavior: error capabilities', () => {
  let server: Server
  let client: ReturnType<typeof getClient<typeof chain>>

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [tempoModerato],
        features: 'all',
        transports: { [tempoModerato.id]: http('https://rpc.moderato.tempo.xyz') },
      }).listener,
    )
    client = getClient({ chain: tempoModerato, transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('behavior: returns requireFunds on InsufficientBalance when errors capability is enabled', async () => {
    const sender = accounts[10]!

    const result = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.transfer.call({
          token: addresses.alphaUsd,
          to: recipient.address,
          amount: parseUnits('100', 6),
        }),
      ],
      capabilities: { errors: true },
    })

    expect(result.capabilities).toMatchInlineSnapshot(`
    	{
    	  "balanceDiffs": {
    	    "0x0eB552e73e6f8E0922749e0fB08af2a71ECb2b7F": [
    	      {
    	        "address": "0x20c0000000000000000000000000000000000001",
    	        "decimals": 6,
    	        "direction": "outgoing",
    	        "formatted": "100",
    	        "name": "AlphaUSD",
    	        "recipients": [
    	          "0xAF4311d557fBC876059e39306ec1f3343753df29",
    	        ],
    	        "symbol": "AlphaUSD",
    	        "value": "0x5f5e100",
    	      },
    	    ],
    	  },
    	  "error": {
    	    "abiItem": {
    	      "inputs": [
    	        {
    	          "name": "available",
    	          "type": "uint256",
    	        },
    	        {
    	          "name": "required",
    	          "type": "uint256",
    	        },
    	        {
    	          "name": "token",
    	          "type": "address",
    	        },
    	      ],
    	      "name": "InsufficientBalance",
    	      "type": "error",
    	    },
    	    "data": "0x832f98b500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000005f5e10000000000000000000000000020c0000000000000000000000000000000000001",
    	    "errorName": "InsufficientBalance",
    	    "message": "Insufficient balance. Required: 100000000, available: 0.",
    	  },
    	  "requireFunds": {
    	    "amount": "0x5f5e100",
    	    "decimals": 6,
    	    "formatted": "100",
    	    "symbol": "AlphaUSD",
    	    "token": "0x20C0000000000000000000000000000000000001",
    	  },
    	  "sponsored": false,
    	}
    `)
  })

  test('behavior: returns error capability on generic revert when errors capability is enabled', async () => {
    const sender = accounts[10]!

    const result = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.grantRoles.call({
          token: addresses.alphaUsd,
          role: 'issuer',
          to: sender.address,
        }),
      ],
      capabilities: { errors: true },
    })

    expect(result.capabilities).toMatchInlineSnapshot(`
    	{
    	  "error": {
    	    "abiItem": {
    	      "inputs": [],
    	      "name": "Unauthorized",
    	      "type": "error",
    	    },
    	    "data": "0x82b42900",
    	    "errorName": "Unauthorized",
    	    "message": "Unauthorized.",
    	  },
    	  "sponsored": false,
    	}
    `)
  })

  test('default: throws JSON-RPC error on InsufficientBalance', async () => {
    const sender = accounts[10]!
    const error = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.transfer.call({
          token: addresses.alphaUsd,
          to: recipient.address,
          amount: parseUnits('100', 6),
        }),
      ],
    }).then(
      () => undefined,
      (e: BaseError) => e,
    )
    expect(error).toBeDefined()
    // Walk the viem error chain to the underlying RPC error. The default path
    // surfaces the chain revert as a JSON-RPC error (`code: 3`) with the
    // ABI-encoded `InsufficientBalance(uint256, uint256, address)` selector.
    const rpc = error?.walk(isRpcError) as { data?: string } | undefined
    expect(rpc?.data?.startsWith('0x832f98b5')).toBe(true)
  })

  test('default: throws JSON-RPC error on generic revert', async () => {
    const sender = accounts[10]!
    const error = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.grantRoles.call({
          token: addresses.alphaUsd,
          role: 'issuer',
          to: sender.address,
        }),
      ],
    }).then(
      () => undefined,
      (e: BaseError) => e,
    )
    expect(error).toBeDefined()
    const rpc = error?.walk(isRpcError) as { data?: string } | undefined
    // ABI-encoded `Unauthorized()`.
    expect(rpc?.data).toBe('0x82b42900')
  })

  test('behavior: explicit `errors: false` matches default JSON-RPC error behavior', async () => {
    const sender = accounts[10]!
    const error = await fillTransaction(client, {
      account: sender.address,
      calls: [
        Actions.token.transfer.call({
          token: addresses.alphaUsd,
          to: recipient.address,
          amount: parseUnits('100', 6),
        }),
      ],
      capabilities: { errors: false } as never,
    }).then(
      () => undefined,
      (e: BaseError) => e,
    )
    expect(error).toBeDefined()
    const rpc = error?.walk(isRpcError) as { data?: string } | undefined
    expect(rpc?.data?.startsWith('0x832f98b5')).toBe(true)
  })
})

function isRpcError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && (e as { code: unknown }).code === 3
}

describe('behavior: mainnet autoSwap with USDC.e → PathUSD', () => {
  let server: Server
  let mainnetClient: ReturnType<typeof getClient<typeof tempo>>

  const mainnetUsdce = '0x20c000000000000000000000b9537d11c60e8b50' as const
  const mainnetPathUsd = '0x20c0000000000000000000000000000000000000' as const
  const mainnetSender = '0xb472f3ca15f34Db22d43FA503043F1e6541AC085' as const
  const mainnetRpcUrl = 'https://rpc.presto.tempo.xyz'
  // Keep the swap small: this runs against live mainnet DEX liquidity.
  const amount = parseUnits('0.001', 6)

  beforeAll(async () => {
    server = await createServer(
      relay({
        chains: [tempo],
        features: 'all',
        transports: { [tempo.id]: http(mainnetRpcUrl) },
      }).listener,
    )
    mainnetClient = getClient({ chain: tempo, transport: http(server.url) })
  })

  afterAll(() => {
    server.close()
  })

  test('behavior: auto-swaps USDC.e → PathUSD when sender has USDC.e but no PathUSD', async (context) => {
    // Skip rather than fail when live mainnet DEX liquidity can't cover the swap.
    const quotable = await Actions.dex
      .getBuyQuote(getClient({ chain: tempo, transport: http(mainnetRpcUrl) }), {
        amountOut: amount,
        tokenIn: mainnetUsdce,
        tokenOut: mainnetPathUsd,
      })
      .then(
        () => true,
        () => false,
      )
    if (!quotable) context.skip('mainnet DEX has insufficient USDC.e → PathUSD liquidity')

    const result = await fillTransaction(mainnetClient, {
      account: mainnetSender,
      calls: [
        Actions.token.transfer.call({
          token: mainnetPathUsd,
          to: recipient.address,
          amount,
        }),
      ],
    })

    // Expected: relay detects InsufficientBalance for PathUSD, auto-swaps
    // USDC.e → PathUSD via DEX, and returns a filled transaction with swap calls.
    const { transaction, capabilities } = result
    expect(transaction.gas).toBeDefined()
    expect(transaction.nonce).toBeDefined()
    expect(transaction.calls!.length).toBeGreaterThanOrEqual(3) // approve + swap + transfer

    expect(capabilities?.autoSwap).toBeDefined()
    expect(capabilities?.autoSwap?.maxIn.token.toLowerCase()).toBe(mainnetUsdce.toLowerCase())
    expect(capabilities?.autoSwap?.minOut.token.toLowerCase()).toBe(mainnetPathUsd.toLowerCase())
    expect(capabilities?.sponsored).toBe(false)

    // Should NOT have requireFunds — autoSwap should handle it.
    expect((capabilities as Record<string, unknown>)?.requireFunds).toBeUndefined()
  })
})

describe('behavior: sponsored fills and the fee-token balance', () => {
  const sponsorToken = Addresses.pathUsd
  // Holds AlphaUSD only, so a fee in pathUSD looks unaffordable to it.
  const sender = Account.fromSecp256k1(generatePrivateKey())
  const balanceSelector = toFunctionSelector('balanceOf(address)').slice(2)

  beforeAll(async () => {
    const rpc = getClient({ account: accounts[0]! })
    await sendTransactionSync(rpc, {
      feeToken: sponsorToken,
      calls: [
        Actions.token.mint.call({
          token: addresses.alphaUsd,
          amount: parseUnits('100', 6),
          to: sender.address,
        }),
        Actions.token.approve.call({
          token: sponsorToken,
          spender: Addresses.stablecoinDex,
          amount: parseUnits('100', 6),
        }),
      ],
      throwOnReceiptRevert: true,
    })
    // A bid for AlphaUSD would let autoSwap buy the sender pathUSD.
    await Actions.dex.createPairSync(rpc, { base: addresses.alphaUsd }).catch(() => {})
    await Actions.dex.placeSync(rpc, {
      token: addresses.alphaUsd,
      amount: parseUnits('100', 6),
      type: 'buy',
      tick: Tick.fromPrice('0.999'),
    })
  })

  /**
   * Relays through a transport that records when each fill answers and when a `balanceOf` is
   * read. `holdFill` keeps an unsponsored fill's answer back until a balance read starts, or 1 s
   * passes.
   */
  async function serve(options: {
    holdFill?: boolean | undefined
    validate?: boolean | undefined
  }) {
    const upstream = http()({ chain, retryCount: 0 })
    const events: string[] = []
    const balance = Promise.withResolvers<void>()
    const server = await createServer(
      relay({
        chains: [chain],
        features: 'all',
        feePayer: {
          account: feePayerAccount,
          feeToken: sponsorToken,
          ...(options.validate === undefined ? {} : { validate: () => options.validate! }),
        },
        resolveTokens: () => localnetTokens,
        transports: {
          [chain.id]: custom({
            async request({ method, params }) {
              const data = (params as { data?: string }[] | undefined)?.[0]?.data ?? ''
              if (method === 'eth_call' && data.includes(balanceSelector)) {
                events.push('balance')
                balance.resolve()
              }
              const result = await upstream.request({ method, params } as never)
              if (method === 'eth_fillTransaction') {
                const sponsored = (params as { feePayer?: boolean }[])[0]?.feePayer === true
                if (options.holdFill && !sponsored)
                  await Promise.race([
                    balance.promise,
                    new Promise((resolve) => setTimeout(resolve, 1_000)),
                  ])
                events.push(sponsored ? 'sponsored fill' : 'fill')
              }
              return result
            },
          }),
        },
      }).listener,
    )
    return { client: getClient({ transport: http(server.url) }), events, server }
  }

  for (const [name, validate] of [
    ['no validate', undefined],
    ['validate', true],
  ] as const)
    test(`behavior: keeps the calls and reads no balance after the fill (${name})`, async () => {
      const { client, events, server } = await serve({ validate })
      try {
        const { capabilities, transaction } = await fillTransaction(client, {
          account: sender.address,
          calls: [transferCall()],
        })
        expect({
          autoSwap: capabilities?.autoSwap,
          balancesAfterFill: events
            .slice(events.indexOf('sponsored fill'))
            .filter((event) => event === 'balance').length,
          calls: transaction.calls?.length,
          feeToken: transaction.feeToken,
          fills: events.filter((event) => event.endsWith('fill')),
          signed: !!transaction.feePayerSignature,
          sponsored: capabilities?.sponsored,
        }).toMatchInlineSnapshot(`
          {
            "autoSwap": undefined,
            "balancesAfterFill": 0,
            "calls": 1,
            "feeToken": "0x20c0000000000000000000000000000000000000",
            "fills": [
              "sponsored fill",
            ],
            "signed": true,
            "sponsored": true,
          }
        `)
      } finally {
        server.close()
      }
    })

  test('behavior: a rejected sponsorship still swaps for the fee token', async () => {
    const { client, events, server } = await serve({ holdFill: true, validate: false })
    try {
      const { capabilities, transaction } = await fillTransaction(client, {
        account: sender.address,
        calls: [transferCall()],
        feeToken: sponsorToken,
      })
      expect({
        // The fee token was known before the fill, so its balance was read alongside it.
        balanceBeforeFill: events.indexOf('balance') < events.indexOf('fill'),
        calls: transaction.calls?.length,
        fills: events.filter((event) => event.endsWith('fill')),
        maxIn: capabilities?.autoSwap?.maxIn.token,
        minOut: capabilities?.autoSwap?.minOut.token,
        signed: !!transaction.feePayerSignature,
        sponsored: capabilities?.sponsored,
      }).toMatchInlineSnapshot(`
        {
          "balanceBeforeFill": true,
          "calls": 3,
          "fills": [
            "sponsored fill",
            "fill",
            "fill",
          ],
          "maxIn": "0x20c0000000000000000000000000000000000001",
          "minOut": "0x20c0000000000000000000000000000000000000",
          "signed": false,
          "sponsored": false,
        }
      `)
    } finally {
      server.close()
    }
  })
})
