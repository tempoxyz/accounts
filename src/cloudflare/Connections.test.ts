/**
 * Tests of `Connections.durableObject` against the Durable Objects of `DurableObject.connections` in
 * Miniflare, which runs workerd.
 * @module
 */
import * as Esbuild from 'esbuild'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'

/** The Tempo ID of the Worker's instance. */
const url = 'https://id.example.com'
const resource = 'https://api.example.com/mcp'

/**
 * Runs `contents` in the `fetch` of a Worker, with `accounts`, an instance whose `connections` live
 * in the Worker's Durable Objects, and `accessToken`, a token of Tempo ID `url` for the resource.
 * Each object answers each request to Tempo ID with a refusal whose message is the request's URL.
 * Returns the JSON that the Worker returns. `config` is the source of the objects' configuration.
 */
async function run(contents: readonly string[], options: { config: string }) {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwks = {
    keys: [{ ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'key_1' }],
  }
  const accessToken = await new SignJWT({
    client_id: 'https://app.example.com',
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'key_1', typ: 'at+jwt' })
    .setAudience(resource)
    .setExpirationTime('5m')
    .setIssuedAt()
    .setIssuer(url)
    .setSubject('user_01JZ8Y6Q0000000000000000')
    .sign(privateKey)
  const output = await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    stdin: {
      contents: [
        "import * as Accounts from '../Accounts.ts'",
        "import { Connections, DurableObject } from './index.ts'",
        'const refuse = async (input) => Response.json({ error: "invalid_request", error_description: String(input instanceof Request ? input.url : input) }, { status: 400 })',
        `export const CONNECTIONS = DurableObject.connections(${options.config})`,
        'export default {',
        '  async fetch(request, env) {',
        `    const accessToken = ${JSON.stringify(accessToken)}`,
        '    const accounts = Accounts.create({',
        "      clientId: 'https://api.example.com',",
        "      clientSecret: 'secret',",
        `      connections: Connections.durableObject(env.CONNECTIONS, { resource: ${JSON.stringify(resource)} }),`,
        `      fetch: async () => Response.json(${JSON.stringify(jwks)}),`,
        `      url: ${JSON.stringify(url)},`,
        '    })',
        ...contents,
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
      compatibilityDate: '2026-01-01',
      compatibilityFlags: ['nodejs_compat'],
      durableObjects: {
        CONNECTIONS: { className: 'CONNECTIONS', useSQLite: true },
      },
      modules: true,
      script: output.outputFiles[0]!.text,
    }),
  )
  onTestFinished(() => miniflare.dispose())
  const response = await miniflare.dispatchFetch('http://localhost/')
  return (await response.json()) as unknown
}

describe('Connections.durableObject', () => {
  test("behavior: redeems at the Tempo ID of the Worker's instance, or of `config` that names one", async () => {
    const contents = [
      'const redeemed = await accounts.connections.connect({ accessToken }).then(() => "connected", (e) => e.message)',
      'return Response.json(redeemed)',
    ]

    const result = await Promise.all([
      run(contents, {
        config: "() => ({ clientSecret: 'secret', fetch: refuse })",
      }),
      run(contents, {
        config:
          "() => ({ clientSecret: 'secret', fetch: refuse, url: 'https://other-id.example.com' })",
      }),
    ])

    expect(result).toMatchInlineSnapshot(`
      [
        "https://id.example.com/v1/access-keys/connect",
        "https://other-id.example.com/v1/access-keys/connect",
      ]
    `)
  })
})
