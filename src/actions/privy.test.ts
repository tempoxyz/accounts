/**
 * Runs `Actions.privy.signIn` against a scripted Tempo ID, and checks the account that it returns,
 * its refusal of a response for another account, and the chain of its exchange.
 * @module
 */
import { Base64, Hex } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { Actions } from 'viem/tempo'
import { describe, expect, test } from 'vite-plus/test'
import type { Config } from '../Accounts.js'
import * as Privy from './privy.js'

const wallet = '0x00000000000000000000000000000000000000cc'
const passkeyAccount = '0x00000000000000000000000000000000000000dd'
const other = '0x00000000000000000000000000000000000000ee'

const idToken = `e30.${Base64.fromString(
  JSON.stringify({ email: 'user@example.com', sub: 'user_1' }),
  { pad: false, url: true },
)}.signature`

/** Returns a Tempo Account of the response, which the wallet at `address` owns. */
function tempo(address: `0x${string}`) {
  return {
    address,
    config: {
      owners: [{ owner: wallet, type: 'linked', weight: 1 }],
      salt: `0x${'0'.repeat(64)}`,
      threshold: 1,
      version: '0x1',
    },
    realm: { id: 'default', name: 'Tempo' },
  }
}

/** Returns the tokens of a successful exchange, beside `fields`. */
function tokens(fields: Record<string, unknown> = {}) {
  return {
    access_token: 'access-token',
    expires_in: 300,
    id_token: idToken,
    refresh_token: 'refresh-token',
    ...fields,
  }
}

/**
 * Returns the configuration of an instance whose `fetch` answers each token request with the next
 * of `responses`, and records each request's path and form.
 */
function setup(options: {
  responses: readonly Record<string, unknown>[]
  switchTo?: number | undefined
}) {
  const { responses, switchTo } = options
  const requests: { body: Record<string, string>; pathname: string }[] = []
  let index = 0
  // The instance's chain, which a switch during the first token request changes.
  let chainId = 4217
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input))
    requests.push({
      body: Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))),
      pathname,
    })
    if (pathname === '/oauth2/revoke')
      return Promise.resolve(new Response(null))
    if (switchTo !== undefined) chainId = switchTo
    if (pathname === '/oauth2/token')
      return Promise.resolve(Response.json(responses[index++]))
    return Promise.reject(new Error(`Unexpected request to ${pathname}.`))
  }) as typeof globalThis.fetch
  const auth = {
    get chainId() {
      return chainId
    },
    clientId: 'tempo-cash',
    fetch,
    scope: 'openid email offline_access',
    url: 'https://id.example.com',
  } as Config
  return { auth, requests }
}

describe('signIn', () => {
  test('returns the account that the response names, and none for a named account that the response does not list', async () => {
    const listed = setup({
      responses: [
        tokens({ account: wallet, tempo: [tempo(other), tempo(wallet)] }),
      ],
    })
    const unlisted = setup({
      responses: [tokens({ account: wallet, tempo: [tempo(other)] })],
    })

    const [named, missing] = await Promise.all([
      Privy.signIn(listed.auth, { identityToken: idToken, skipUpgrade: true }),
      Privy.signIn(unlisted.auth, {
        identityToken: idToken,
        skipUpgrade: true,
      }),
    ])

    expect({
      missing: missing.account?.address,
      named: named.account?.address,
    }).toMatchInlineSnapshot(`
      {
        "missing": undefined,
        "named": "0x00000000000000000000000000000000000000cc",
      }
    `)
  })

  test('returns the account that the request names, and none when the response does not list it, for a response that names no account', async () => {
    const listed = setup({
      responses: [tokens({ tempo: [tempo(other), tempo(passkeyAccount)] })],
    })
    const unlisted = setup({ responses: [tokens({ tempo: [tempo(other)] })] })

    const [named, missing] = await Promise.all([
      Privy.signIn(listed.auth, {
        account: passkeyAccount,
        identityToken: idToken,
        skipUpgrade: true,
      }),
      Privy.signIn(unlisted.auth, {
        account: passkeyAccount,
        identityToken: idToken,
        skipUpgrade: true,
      }),
    ])

    expect({
      missing: missing.account?.address,
      named: named.account?.address,
    }).toMatchInlineSnapshot(`
      {
        "missing": undefined,
        "named": "0x00000000000000000000000000000000000000dd",
      }
    `)
  })

  test('returns no account for a response whose list of accounts is no array, and keeps its tokens', async () => {
    const { auth, requests } = setup({
      responses: [tokens({ tempo: { address: wallet } })],
    })

    const result = await Privy.signIn(auth, {
      identityToken: idToken,
      skipUpgrade: true,
    })

    expect({
      account: result.account,
      paths: requests.map((request) => request.pathname),
      refreshToken: result.refreshToken,
    }).toMatchInlineSnapshot(`
      {
        "account": undefined,
        "paths": [
          "/oauth2/token",
        ],
        "refreshToken": "refresh-token",
      }
    `)
  })

  test('refuses a response for another account than the request names, and revokes its refresh token', async () => {
    const { auth, requests } = setup({
      responses: [tokens({ account: other, tempo: [tempo(other)] })],
    })

    const error = await Privy.signIn(auth, {
      account: passkeyAccount,
      identityToken: idToken,
      skipUpgrade: true,
    }).catch((error: unknown) => error as Error & { reason?: string })

    expect({
      message: error instanceof Error ? error.message : error,
      paths: requests.map((request) => request.pathname),
      reason: (error as { reason?: string }).reason,
    }).toMatchInlineSnapshot(`
      {
        "message": "Token exchange refused: the response names another account than the request. Exchange the token again.",
        "paths": [
          "/oauth2/token",
          "/oauth2/revoke",
        ],
        "reason": "unexpected",
      }
    `)
  })

  test('names the chain at the call in the exchange, and refuses an upgrade on the chain that the instance switched to during it', async () => {
    // The instance switches from chain 4217 to chain 42431 while the exchange's request runs.
    const switched = 42431
    const envelope = TxEnvelopeTempo.from({
      calls: [
        Actions.accounts.upgrade.call({
          owners: [{ owner: wallet, weight: 1 }],
          threshold: 1,
        }),
      ],
      chainId: switched,
      feePayerSignature: null,
      gas: 100_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      nonce: 0n,
      validBefore: Math.floor(Date.now() / 1000) + 300,
    })
    const { auth, requests } = setup({
      switchTo: switched,
      responses: [
        {
          next: {
            account: wallet,
            challenge: TxEnvelopeTempo.getSignPayload(envelope),
            chainId: Hex.fromNumber(switched),
            transaction: TxEnvelopeTempo.serialize(envelope),
            type: 'wallet_upgrade',
            version: '0x1',
          },
        },
      ],
    })
    const signed: Hex.Hex[] = []

    const error = await Privy.signIn(auth, {
      identityToken: idToken,
      wallet: {
        address: wallet,
        sign: ({ hash }) => {
          signed.push(hash)
          return Promise.resolve('0x')
        },
      },
    }).catch((error: unknown) => error as Error & { reason?: string })

    expect({
      chain: requests[0]?.body.chain_id,
      reason: (error as { reason?: string }).reason,
      signed,
    }).toMatchInlineSnapshot(`
      {
        "chain": "4217",
        "reason": "unexpected",
        "signed": [],
      }
    `)
  })
})
