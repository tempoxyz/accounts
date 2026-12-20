/**
 * Tests the configuration that `AccessToken.create` accepts, and its verifier on tokens that the test
 * signs, which needs no server. Tempo ID's integration suite in `tempoxyz/id` verifies tokens.
 * @module
 */
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from 'jose'
import { Base64, Bytes, Hash } from 'ox'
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

describe('verifyRequest', () => {
  test("accepts a DPoP proof whose `htu` names the request's URL with the default port or an upper-case host, and refuses another path or port, or a claim outside RFC 3986", async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'test' }
    const verifier = AccessToken.create({
      clientId: 'https://app.example',
      fetch: (() =>
        Promise.resolve(
          Response.json({ keys: [jwk] }),
        )) as unknown as typeof globalThis.fetch,
      url,
    })
    const dpop = await generateKeyPair('ES256')
    const proofJwk = await exportJWK(dpop.publicKey)
    const accessToken = await new SignJWT({
      client_id: 'https://app.example',
      cnf: { jkt: await calculateJwkThumbprint(proofJwk) },
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test', typ: 'at+jwt' })
      .setAudience(url)
      .setExpirationTime('5m')
      .setIssuedAt()
      .setIssuer(url)
      .setSubject('user_1')
      .sign(privateKey)
    const ath = Base64.fromBytes(Hash.sha256(Bytes.fromString(accessToken)), {
      pad: false,
      url: true,
    })
    // Another client of the API, such as an MCP client, signs its proof over the URL as it wrote it.
    const verify = async (htu: string) => {
      const proof = await new SignJWT({
        ath,
        htm: 'GET',
        htu,
        jti: crypto.randomUUID(),
      })
        .setProtectedHeader({ alg: 'ES256', jwk: proofJwk, typ: 'dpop+jwt' })
        .setIssuedAt()
        .sign(dpop.privateKey)
      const request = new Request('https://api.example/me', {
        headers: { authorization: `DPoP ${accessToken}`, dpop: proof },
      })
      const token = await AccessToken.verifyRequest(verifier, { request })
      return token?.userId
    }

    const results = {
      // RFC 3986 reads the host as `attacker.example`, and the URL parser as `api.example`.
      backslash: await verify('https://api.example\\@attacker.example/../me'),
      'default port': await verify('https://api.example:443/me'),
      // The URL parser maps the full-width letters to `api`.
      'full-width host': await verify('https://\uff41\uff50\uff49.example/me'),
      'long path': await verify(
        `https://api.example/${'a/'.repeat(64)}${'../'.repeat(64)}me`,
      ),
      normalized: await verify('https://api.example/me'),
      'other path': await verify('https://api.example/other'),
      'other port': await verify('https://api.example:8443/me'),
      'upper-case host': await verify('https://API.example/me'),
      userinfo: await verify('https://user@api.example/me'),
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "backslash": undefined,
        "default port": "user_1",
        "full-width host": undefined,
        "long path": undefined,
        "normalized": "user_1",
        "other path": undefined,
        "other port": undefined,
        "upper-case host": "user_1",
        "userinfo": undefined,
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
