/** Checks backend grants with a separate public issuer. @module */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Base64 } from 'ox'
import { expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as BackendGrant from './BackendGrant.js'

test('revokes only the refused grant when the transport is not the issuer', async () => {
  const issuer = 'https://public.example.com'
  const revoked: string[] = []
  const server = Http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      const fields = new URLSearchParams(body)
      if (request.url === '/oauth2/revoke') {
        revoked.push(fields.get('token')!)
        response.end('{}')
        return
      }
      const grant = fields.get('session_grant')
      const claims = Base64.fromString(
        JSON.stringify({
          aud: 'app',
          email: 'user@example.org',
          exp: Math.floor(Date.now() / 1000) + 60,
          iss: grant === 'accepted' ? issuer : 'https://other.example.com',
          sub: 'user',
        }),
        { pad: false, url: true },
      )
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          access_token: 'access',
          expires_in: 60,
          id_token: `e30.${claims}.signature`,
          refresh_token: grant,
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const auth = Accounts.from({
      clientId: 'app',
      clientSecret: 'secret',
      issuer,
      url: `http://127.0.0.1:${port}`,
    })
    const redeem = (grant: string) =>
      BackendGrant.redeem(auth, {
        fields: { grant_type: 'session_grant', session_grant: grant },
        message: 'No response.',
      })
    expect((await redeem('accepted')).user.id).toMatchInlineSnapshot(`"user"`)
    await expect(redeem('refused')).rejects.toMatchObject({
      code: 'server_error',
    })
    expect(revoked).toMatchInlineSnapshot(`
      [
        "refused",
      ]
    `)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
