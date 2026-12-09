/**
 * Tests of `Connections.attach` through `accounts.connections`, against a local server that
 * answers as Tempo ID.
 * @module
 */
import { exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Address, PublicKey } from 'ox'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Store from '../Store.js'
import * as Connections from './Connections.js'

const clientId = 'https://app.example.com'
const resource = 'https://api.example.com/mcp'

describe('attach.connect', () => {
  test('discards a prepared access key that Tempo ID refuses with `connection_mismatch`, also when no live access key remains', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256', {
      extractable: true,
    })
    const jwks = {
      keys: [{ ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'key_1' }],
    }
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      const { pathname } = new URL(
        request.url ?? '/',
        `http://${request.headers.host}`,
      )
      response.setHeader('content-type', 'application/json')
      if (pathname !== '/v1/access-keys/connect')
        return response.end(JSON.stringify(jwks))
      requests.push(`${request.method} ${pathname}`)
      response.writeHead(403)
      response.end(
        JSON.stringify({
          error: 'invalid_request',
          error_description: 'The nonce does not match the allowance.',
          reason: 'connection_mismatch',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    )
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const store = Store.memory()
    const prepared = Connections.pending(store, { resource })
    const result = await prepared.prepare({
      expiresAt: Date.now() + 60_000,
      request: {
        chainId: 42431,
        clientId,
        expiresAt: Date.now() + 60_000,
        id: 'jti_1',
        nonce: 'nonce_1',
      },
    })
    const address = Address.fromPublicKey(PublicKey.fromHex(result!.publicKey))
    const accessToken = await new SignJWT({
      api_access_keys: [
        {
          account: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
          address,
          chain_id: 42431,
        },
      ],
      client_id: clientId,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'key_1', typ: 'at+jwt' })
      .setAudience(resource)
      .setExpirationTime('5m')
      .setIssuedAt()
      .setIssuer(url)
      .setSubject('user_01JZ8Y6Q0000000000000000')
      .sign(await importJWK(await exportJWK(privateKey), 'RS256'))
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'https://api.example.com',
      clientSecret: 'secret',
      connections: { resource, store },
      url,
    })

    const errors: unknown[] = []
    for (const _ of [1, 2])
      errors.push(
        await accounts.connections.connect({ accessToken }).then(
          () => 'connected',
          (error: unknown) =>
            error instanceof Accounts.RequestError
              ? `${error.reason} ${error.status}`
              : error,
        ),
      )
    const remaining = await prepared.read({ addresses: [address], clientId })

    expect({ errors, remaining, requests }).toMatchInlineSnapshot(`
      {
        "errors": [
          "unknown_allowance 0",
          "unknown_allowance 0",
        ],
        "remaining": [],
        "requests": [
          "POST /v1/access-keys/connect",
        ],
      }
    `)
  })
})
