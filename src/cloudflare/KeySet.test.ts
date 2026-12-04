/**
 * Tests of `KeySet.cacheApi` in Miniflare, which runs workerd.
 * @module
 */
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import * as Http from 'node:http'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'

describe('KeySet.cacheApi', () => {
  test('behavior: keeps the access key registration mark write running after a Worker response so the next request skips keyAuthorization', async () => {
    const kv = new Map<string, string>()
    const rpcLog: string[] = []
    let registeredOnChain = false

    const server = Http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(chunk as Buffer))
      req.on('end', () => {
        void (async () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            args?: string[]
            id?: number
            method?: string
            params?: {
              calls?: unknown
              from?: string
              keyAuthorization?: unknown
            }[]
          }
          if (req.url === '/redis') {
            const args = body.args ?? []
            // A remote Redis takes a round trip, longer than the Worker takes to return its response.
            await new Promise((resolve) => setTimeout(resolve, 30))
            let result: unknown = null
            if (args[0] === 'GET') result = kv.get(args[1]!) ?? null
            else if (args[0] === 'SET') {
              kv.set(args[1]!, args[2]!)
              result = 'OK'
            } else if (args[0] === 'DEL') {
              kv.delete(args[1]!)
              result = 1
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ result }))
            return
          }
          if (req.url === '/rpc') {
            const hasKa = Boolean(body.params?.[0]?.keyAuthorization)
            rpcLog.push(`${body.method}${hasKa ? ':withKA' : ''}`)
            if (body.method === 'eth_fillTransaction') {
              if (hasKa && registeredOnChain) {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(
                  JSON.stringify({
                    error: {
                      code: -32000,
                      message: 'execution reverted: KeyAlreadyExists',
                    },
                    id: body.id,
                    jsonrpc: '2.0',
                  }),
                )
                return
              }
              const tx = {
                calls: body.params?.[0]?.calls,
                chainId: '0xa5bf',
                from: body.params?.[0]?.from,
                gas: '0x5208',
                maxFeePerGas: '0x1',
                maxPriorityFeePerGas: '0x1',
                nonce: '0x0',
                nonceKey: '0x0',
                type: '0x76',
                ...(hasKa
                  ? { keyAuthorization: body.params?.[0]?.keyAuthorization }
                  : {}),
              }
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(
                JSON.stringify({ id: body.id, jsonrpc: '2.0', result: { tx } }),
              )
              return
            }
            if (body.method === 'eth_sendRawTransactionSync') {
              registeredOnChain = true
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(
                JSON.stringify({
                  id: body.id,
                  jsonrpc: '2.0',
                  result: {
                    blockHash: `0x${'1'.repeat(64)}`,
                    blockNumber: '0x1',
                    from: '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf',
                    logs: [
                      {
                        address: '0x20c0000000000000000000000000000000000000',
                        blockHash: `0x${'1'.repeat(64)}`,
                        blockNumber: '0x1',
                        data: '0x0000000000000000000000000000000000000000000000000000000000000001',
                        logIndex: '0x0',
                        removed: false,
                        topics: [
                          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                          '0x0000000000000000000000007e5f4552091a69125d5dfcb7b8c2659029395bdf',
                          '0x000000000000000000000000000000000000000000000000000000000000dead',
                        ],
                        transactionHash: `0x${'2'.repeat(64)}`,
                        transactionIndex: '0x0',
                      },
                    ],
                    status: '0x1',
                    transactionHash: `0x${'2'.repeat(64)}`,
                    transactionIndex: '0x0',
                  },
                }),
              )
              return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({ id: body.id, jsonrpc: '2.0', result: '0xa5bf' }),
            )
          }
        })()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    )
    const { port } = server.address() as { port: number }

    const output = await Esbuild.build({
      bundle: true,
      conditions: ['workerd', 'worker', 'browser'],
      external: ['cloudflare:workers'],
      format: 'esm',
      logLevel: 'silent',
      platform: 'browser',
      stdin: {
        contents: [
          "import { KeyAuthorization } from 'ox/tempo'",
          "import { http } from 'viem'",
          "import { Account, Actions } from 'viem/tempo'",
          "import { tempoTestnet } from 'viem/tempo/chains'",
          "import { Accounts, KeySet, Store } from './index.ts'",
          "import { backend, viem } from '../plugins/index.ts'",
          "const root = Account.fromSecp256k1('0x0000000000000000000000000000000000000000000000000000000000000001')",
          "const pk = '0x0000000000000000000000000000000000000000000000000000000000000002'",
          'const ak = Account.fromSecp256k1(pk, { access: root })',
          'let sessionPromise',
          'async function getSession() {',
          '  sessionPromise ??= (async () => {',
          '    const signed = await root.signKeyAuthorization(',
          '      { accessKeyAddress: ak.accessKeyAddress, keyType: ak.keyType },',
          '      { chainId: tempoTestnet.id, expiry: Math.floor(Date.now() / 1000) + 3600 },',
          '    )',
          '    return {',
          "      accessKey: { account: root.address, chainId: tempoTestnet.id, keyAuthorization: KeyAuthorization.toRpc(signed), privateKey: pk, type: 'secp256k1' },",
          "      accessToken: 'eyJ.eyJ.sig',",
          '      expiresAt: Date.now() + 3_600_000,',
          "      id: 'a'.repeat(43),",
          "      method: 'tempo-id',",
          "      user: { email: 'new@example.com', id: 'u_1' },",
          '    }',
          '  })()',
          '  return sessionPromise',
          '}',
          'export default {',
          '  async fetch() {',
          '    const store = Store.redis({',
          '      async sendCommand(args) {',
          `        const response = await fetch('http://127.0.0.1:${port}/redis', {`,
          '          body: JSON.stringify({ args }),',
          "          headers: { 'content-type': 'application/json' },",
          "          method: 'POST',",
          '        })',
          '        return (await response.json()).result',
          '      },',
          '    })',
          '    const accounts = Accounts.create({',
          '      chain: tempoTestnet.id,',
          "      clientId: 'https://app.example.com',",
          '      keySet: KeySet.cacheApi(),',
          '      plugins: [',
          '        backend({ store }),',
          `        viem({ transport: http('http://127.0.0.1:${port}/rpc') }),`,
          '      ],',
          "      url: 'http://127.0.0.1:9',",
          '    })',
          '    const session = await getSession()',
          '    const client = accounts.viem({ session })',
          '    const { receipt } = await Actions.token.transferSync(client, {',
          '      amount: 1n,',
          "      to: '0x000000000000000000000000000000000000dEaD',",
          "      token: '0x20c0000000000000000000000000000000000000',",
          '    })',
          '    return Response.json({ hash: receipt.transactionHash })',
          '  },',
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-10-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        script: output.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => miniflare.dispose())

    // First transfer registers the access key and writes its mark in the background.
    const first = await miniflare.dispatchFetch('http://localhost/transfer')
    expect(first.status).toBe(200)
    await first.json()
    const firstRpc = [...rpcLog]
    rpcLog.length = 0

    // Wait for `waitUntil` background work to land in Redis before the second request.
    await new Promise((resolve) => setTimeout(resolve, 120))
    const storedAfterFirst = kv.size

    // Second transfer in a fresh instance reads the mark and skips keyAuthorization.
    const second = await miniflare.dispatchFetch('http://localhost/transfer')
    expect(second.status).toBe(200)
    await second.json()

    expect({
      firstRpc,
      secondRpc: [...rpcLog],
      storedAfterFirst,
    }).toMatchInlineSnapshot(`
      {
        "firstRpc": [
          "eth_fillTransaction:withKA",
          "eth_sendRawTransactionSync",
        ],
        "secondRpc": [
          "eth_fillTransaction",
          "eth_sendRawTransactionSync",
        ],
        "storedAfterFirst": 1,
      }
    `)
  }, 30_000)
})
