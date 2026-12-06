/**
 * Tests of `KeySet.cacheApi` in Miniflare, which runs workerd.
 * @module
 */
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'

describe('KeySet.cacheApi', () => {
  test('behavior: keeps the access key registration mark write running after a Worker response so the next request skips keyAuthorization', async () => {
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
          "import { Account } from 'viem/tempo'",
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
          '  async fetch(request, env) {',
          '    const url = new URL(request.url)',
          '    const store = Store.workersKv(env.STORE)',
          '    const accounts = Accounts.create({',
          '      chain: tempoTestnet.id,',
          "      clientId: 'https://app.example.com',",
          '      keySet: KeySet.cacheApi(),',
          '      plugins: [backend({ store }), viem()],',
          "      url: 'http://127.0.0.1:9',",
          '    })',
          '    const session = await getSession()',
          '    const client = accounts.viem({ session })',
          '    const registration = {',
          '      accessKey: ak.accessKeyAddress,',
          '      address: root.address,',
          '      chainId: tempoTestnet.id,',
          '    }',
          "    if (url.pathname === '/mark') {",
          '      // Viem removes the key authorization once the chain registered the access key, which',
          '      // writes the registration mark in the background.',
          '      await client.account.keyAuthorizationManager.remove(registration)',
          '      return Response.json({ marked: true })',
          '    }',
          '    const pending = await client.account.keyAuthorizationManager.get(registration)',
          '    return Response.json({ hasPending: pending !== undefined })',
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
        kvNamespaces: ['STORE'],
        modules: true,
        script: output.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => miniflare.dispose())
    const kv = await miniflare.getKVNamespace('STORE')

    // First request marks the access key registered and writes the mark in the background via waitUntil.
    const first = await miniflare.dispatchFetch('http://localhost/mark')
    const firstBody = await first.json()

    await expect
      .poll(async () => (await kv.list()).keys.length)
      .toBeGreaterThan(0)
    const keysAfterFirst = (await kv.list()).keys.length

    // Next request in a fresh instance reads the persisted mark and skips keyAuthorization.
    const second = await miniflare.dispatchFetch('http://localhost/check')
    const secondBody = await second.json()

    expect({
      firstBody,
      firstStatus: first.status,
      keysAfterFirst,
      secondBody,
      secondStatus: second.status,
    }).toMatchInlineSnapshot(`
      {
        "firstBody": {
          "marked": true,
        },
        "firstStatus": 200,
        "keysAfterFirst": 1,
        "secondBody": {
          "hasPending": false,
        },
        "secondStatus": 200,
      }
    `)
  }, 30_000)
})
