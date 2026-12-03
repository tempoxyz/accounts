/**
 * Tests the configuration that `AccessToken.create` accepts, and its verifier on tokens that the test
 * signs, which needs no server. Tempo ID's integration suite in `tempoxyz/id` verifies tokens.
 * @module
 */
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, test } from 'vite-plus/test'
import * as AccessToken from './AccessToken.js'

/** The origin of the issuer, which no test reaches. */
const url = 'https://id.test'

/** The registered resource of the API. */
const resource = 'https://mcp.example.com/mcp'

describe('create', () => {
  test('creates a verifier from a configuration without `clientId`, with `clientIds`', () => {
    expect(() =>
      AccessToken.create({ url }, { audience: resource, clientIds: 'any' }),
    ).not.toThrow()
  })

  test('throws for a configuration without `clientId`, and no `clientIds`', () => {
    expect(() =>
      AccessToken.create({ url }, { audience: resource }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: Missing \`clientIds\`: the configuration names no \`clientId\`. Name the client IDs, or set \`clientId\`.]`,
    )
  })

  test('verifyAccessKeyRequest refuses the token of an app outside `clientIds`', async () => {
    const keys = await issuer()
    const verifier = AccessToken.create(
      { fetch: keys.fetch, url },
      { audience: resource, clientIds: ['https://app.example'] },
    )
    const clientIds = ['https://app.example', 'https://other.example']

    const results = await Promise.all(
      clientIds.map(async (clientId) => [
        clientId,
        await verifier
          .verifyAccessKeyRequest({ token: await keys.sign({ clientId }) })
          .then(
            (request) => request.clientId,
            (error: Error) => error.name,
          ),
      ]),
    )

    expect(Object.fromEntries(results)).toMatchInlineSnapshot(`
      {
        "https://app.example": "https://app.example",
        "https://other.example": "AccessToken.InvalidError",
      }
    `)
  })
})

/** Returns a signer of access key request tokens, and a `fetch` that serves its key set. */
async function issuer() {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'test' }
  return {
    fetch: (() =>
      Promise.resolve(
        Response.json({ keys: [jwk] }),
      )) as unknown as typeof globalThis.fetch,
    /** Signs an access key request token of the app `clientId`, which every other check admits. */
    sign: (options: { clientId: string }) =>
      new SignJWT({
        chain_id: 4217,
        client_id: options.clientId,
        nonce: crypto.randomUUID(),
      })
        .setProtectedHeader({
          alg: 'RS256',
          kid: 'test',
          typ: 'access-key-request+jwt',
        })
        .setAudience(resource)
        .setExpirationTime('5m')
        .setIssuedAt()
        .setIssuer(url)
        .setJti(crypto.randomUUID())
        .sign(privateKey),
  }
}
