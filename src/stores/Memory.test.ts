/**
 * Tests of `Store.memory` in a runtime without weak references.
 * @module
 */
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'

describe('Store.memory', () => {
  test('restores a session without `WeakRef`', async () => {
    const output = await Esbuild.build({
      bundle: true,
      conditions: ['workerd', 'worker', 'browser'],
      external: ['cloudflare:workers'],
      format: 'esm',
      platform: 'browser',
      stdin: {
        contents: `
          import * as Accounts from '../Accounts.ts'
          import * as Session from '../Session.ts'
          import * as Store from '../Store.ts'

          export default {
            async fetch() {
              const store = Store.memory()
              const session = Session.from({
                accessToken: 'access-token',
                expiresAt: Date.now() + 3_600_000,
                refreshToken: 'refresh-token',
                user: { email: 'user@example.com', id: 'user_1' },
              })
              await store.setItem('tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",42431]', {
                state: { session },
                version: 0,
              })

              const accounts = Accounts.create({
                chain: 'testnet',
                clientId: 'tempo-example-mobile',
                store,
                url: 'http://127.0.0.1:9',
              })
              const restored = await accounts.session.get()

              return Response.json({
                status: accounts.session.status.get().status,
                user: restored?.user.id,
                weakRef: typeof WeakRef,
              })
            },
          }
        `,
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const worker = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2025-01-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        script: output.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => worker.dispose())

    const response = await worker.dispatchFetch('http://localhost/')
    if (!response.ok) throw new Error(await response.text())

    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "status": "signedIn",
        "user": "user_1",
        "weakRef": "undefined",
      }
    `)
  }, 30_000)
})
