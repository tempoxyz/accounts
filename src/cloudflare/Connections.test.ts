/**
 * Tests of `Connections.durableObject` against the Durable Objects of `DurableObject.connections` in
 * Miniflare, which runs workerd.
 * @module
 */
import * as Esbuild from 'esbuild'
import { exportJWK, generateKeyPair } from 'jose'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'

/** The Tempo ID of the Worker's instance. */
const url = 'https://id.example.com'
const resource = 'https://api.example.com/mcp'

/**
 * Runs `contents` in the `fetch` of a Worker, with `accounts`, an instance whose `connections` live
 * in the Worker's Durable Objects, and `accessToken`, a token of Tempo ID `url` for the resource.
 * The Worker first prepares an access key in the app's object, as the access key endpoint does, and
 * the token names it in `api_access_keys`. Each object answers each request to Tempo ID with a
 * refusal whose message is the request's URL. Returns the JSON that the Worker returns. `config` is
 * the source of the objects' configuration.
 */
async function run(contents: readonly string[], options: { config: string }) {
  const { privateKey, publicKey } = await generateKeyPair('RS256', {
    extractable: true,
  })
  const jwks = {
    keys: [{ ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'key_1' }],
  }
  const signingKey = await exportJWK(privateKey)
  const output = await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'browser',
    stdin: {
      contents: [
        "import { importJWK, SignJWT } from 'jose'",
        "import { Address, PublicKey } from 'ox'",
        "import * as Accounts from '../Accounts.ts'",
        "import { Connections, DurableObject } from './index.ts'",
        'const refuse = async (input) => Response.json({ error: "invalid_request", error_description: String(input instanceof Request ? input.url : input) }, { status: 400 })',
        `export const CONNECTIONS = DurableObject.connections(${options.config})`,
        'export default {',
        '  async fetch(request, env) {',
        `    const connections = Connections.durableObject(env.CONNECTIONS, { resource: ${JSON.stringify(resource)} })`,
        `    const { prepared } = connections.adapter({ apiClientId: 'https://api.example.com', resource: ${JSON.stringify(resource)}, url: ${JSON.stringify(url)} })`,
        "    const request_ = { chainId: 4217, clientId: 'https://app.example.com', expiresAt: Date.now() + 60_000, id: 'jti_1', nonce: 'nonce_1' }",
        '    const { publicKey } = await prepared.prepare({ expiresAt: request_.expiresAt, request: request_ })',
        '    const address = Address.fromPublicKey(PublicKey.fromHex(publicKey))',
        `    const accessToken = await new SignJWT({ api_access_keys: [{ account: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326', address, chain_id: 4217 }], client_id: 'https://app.example.com' })`,
        "      .setProtectedHeader({ alg: 'RS256', kid: 'key_1', typ: 'at+jwt' })",
        `      .setAudience(${JSON.stringify(resource)})`,
        "      .setExpirationTime('5m')",
        '      .setIssuedAt()',
        `      .setIssuer(${JSON.stringify(url)})`,
        "      .setSubject('user_01JZ8Y6Q0000000000000000')",
        `      .sign(await importJWK(${JSON.stringify(signingKey)}, 'RS256'))`,
        '    const accounts = Accounts.create({',
        "      clientId: 'https://api.example.com',",
        "      clientSecret: 'secret',",
        '      connections,',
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
