/**
 * Runs `Actions.device.authorize` against a device grant that a local server answers: the lifetime
 * that the approval's access key keeps.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Address, Base64, Secp256k1 } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { describe, expect, test } from 'vite-plus/test'
import { from } from '../Accounts.js'
import * as SignIn from '../internal/SignIn.js'
import { authorize } from './device.js'

describe('Actions.device.authorize', () => {
  test('keeps the lifetime of the code request for the expiry that the request named, after a poll that found the code pending', async () => {
    const lifetime = await granted({ shortenBy: 0 })

    expect(lifetime).toMatchInlineSnapshot(`3600`)
  })

  test('counts the lifetime from the granted expiry when Tempo ID shortens the request', async () => {
    const lifetime = await granted({ shortenBy: 1800 })

    // The granted expiry is 1800 seconds earlier, and the approval arrives after one pending poll.
    expect(lifetime! <= 1800 && lifetime! >= 1797).toMatchInlineSnapshot(`true`)
  })
})

/**
 * Runs a device grant for an access key of one hour, which the server finds pending at the first
 * poll and approves at the second, `shortenBy` seconds before the requested expiry. Returns the
 * lifetime of the session's access key.
 */
async function granted(options: granted.Options) {
  const owner = Secp256k1.randomPrivateKey()
  const claims = Base64.fromString(
    JSON.stringify({ email: 'user@example.com', sub: 'user_1' }),
    { pad: false, url: true },
  )
  let requested: { address: Address.Address; expiry: number } | undefined
  let polls = 0
  const server = Http.createServer((request, response) => {
    let text = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => (text += chunk))
    request.on('end', () =>
      respond(request, response, new URLSearchParams(text)),
    )
  })

  /** Answers the code request, then a poll that finds the code pending, then the approval. */
  function respond(
    request: Http.IncomingMessage,
    response: Http.ServerResponse,
    body: URLSearchParams,
  ) {
    const json = (status: number, value: unknown) =>
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(value))

    if (request.url === '/device/code') {
      requested = JSON.parse(Base64.toString(body.get('key_authorization')!))
      return json(200, {
        device_code: 'device-code',
        expires_in: 600,
        interval: 1,
        user_code: 'BCDF-GHJK',
        verification_uri: 'https://id.example.com/device',
        verification_uri_complete:
          'https://id.example.com/device?code=BCDF-GHJK',
      })
    }

    polls++
    if (polls === 1) return json(400, { error: 'authorization_pending' })
    const authorization = KeyAuthorization.from({
      address: requested!.address,
      chainId: 42431n,
      expiry: requested!.expiry - options.shortenBy,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    return json(200, {
      access_token: 'access-token',
      account: Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey: owner }),
      ),
      expires_in: 3600,
      id_token: `e30.${claims}.signature`,
      key_authorization: KeyAuthorization.toRpc(
        KeyAuthorization.from(authorization, { signature }),
      ),
      token_type: 'Bearer',
    })
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const auth = from({
    chain: 42431,
    clientId: 'cli:acme-example',
    url: `http://127.0.0.1:${port}`,
  })

  try {
    const grant = await authorize(auth, {
      accessKey: { expiry: '1h', limits: [{ limit: '5', token: 'ousd' }] },
    })
    const result = await grant.wait()
    return SignIn.toSession(result).accessKey?.lifetime
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

declare namespace granted {
  type Options = {
    /** The seconds that Tempo ID takes off the requested expiry. */
    shortenBy: number
  }
}
