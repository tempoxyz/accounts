/**
 * Tests that the Privy token exchange signs only for the account that its request names, whatever
 * step the response returns.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as PrivyActions from './privy.js'

describe('Actions.privy.signIn', () => {
  test('throws `unexpected` before the wallet signs a step for another account than the request', async () => {
    const named = '0x00000000000000000000000000000000000000aa'
    const other = '0x00000000000000000000000000000000000000bb'
    const wallet = '0x00000000000000000000000000000000000000cc'
    // The response substitutes another account in its step, as an intermediary that controls it can.
    const auth = Accounts.from({
      clientId: 'client_test',
      fetch: () =>
        Promise.resolve(
          Response.json({
            next: { account: other, type: 'wallet_signature', version: '0x1' },
          }),
        ),
      url: 'http://127.0.0.1:9',
    })
    const signed: string[] = []

    const error = (await PrivyActions.signIn(auth, {
      accessKey: { expiry: '7d' },
      account: named,
      identityToken: 'identity-token',
      wallet: {
        address: wallet,
        sign(parameters) {
          signed.push(parameters.hash)
          return Promise.resolve(`0x${'11'.repeat(65)}` as const)
        },
      },
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      error,
      reason: error.reason,
      signatures: signed.length,
    }).toMatchInlineSnapshot(`
      {
        "error": [Accounts.RequestError: Token exchange refused: the response names a step for another account than the request. Exchange the token again.],
        "reason": "unexpected",
        "signatures": 1,
      }
    `)
  })
})
