/**
 * Tests the refusal of the zero address by the verifiers of the Viem plugin's client, without a
 * server: a transport and a fetch that record each request, and answer none.
 * @module
 */
import { SignatureErc6492 } from 'ox/erc6492'
import { SignatureErc8010 } from 'ox/erc8010'
import { SignatureEnvelope, SignaturePreAuthorized } from 'ox/tempo'
import { concat, custom, keccak256 } from 'viem'
import { generatePrivateKey, sign } from 'viem/accounts'
import { createSiweMessage } from 'viem/siwe'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../../Accounts.js'
import { viem } from '../../plugins/viem.js'
import * as Store from '../../Store.js'

const zeroAddress = '0x0000000000000000000000000000000000000000'

const hash = `0x${'11'.repeat(32)}` as const

// r = 0 and s = 0 recover no key, so the chain's `ecrecover` returns the zero address for each `v`.
const signatures = [`0x${'00'.repeat(64)}1b`, `0x${'00'.repeat(64)}1c`] as const

// The default mode, each mode that skips the token, and the branch that reads the token.
const modes = [
  {},
  { mode: 'eoa' },
  { mode: 'allowAccessKey' },
  { accessToken: 'access-token' },
] as const

/**
 * Returns an instance whose client verifies on a chain and at a Tempo ID that answer nothing, and
 * the requests that reach either. With `code`, the chain answers `eth_getCode` with it.
 */
function instance(options: { code?: `0x${string}` | undefined } = {}) {
  const { code } = options
  const sent: string[] = []
  const accounts = Accounts.create({
    chain: 4217,
    clientId: 'https://app.example.com',
    fetch(input) {
      sent.push(new URL(new Request(input).url).pathname)
      return Promise.reject(new Error('No server listens.'))
    },
    plugins: [
      viem({
        transport: custom(
          {
            request(args) {
              sent.push(args.method)
              if (args.method === 'eth_getCode' && code !== undefined)
                return Promise.resolve(code)
              return Promise.reject(new Error('No node listens.'))
            },
          },
          { retryCount: 0 },
        ),
      }),
    ],
    store: Store.memory(),
    url: 'http://127.0.0.1:9',
  })
  return { accounts, sent }
}

/** Returns a version 2 keychain envelope of a new access key's signature of `hash` for `address`. */
async function keychain(address: `0x${string}`) {
  const { r, s, yParity } = await sign({
    hash: keccak256(concat(['0x04', hash, address])),
    privateKey: generatePrivateKey(),
  })
  return SignatureEnvelope.serialize({
    inner: {
      signature: { r: BigInt(r), s: BigInt(s), yParity: yParity! },
      type: 'secp256k1',
    },
    type: 'keychain',
    userAddress: address,
    version: 'v2',
  })
}

/** Returns `signature` in an ERC-6492 wrapper. */
function erc6492(signature: `0x${string}`) {
  return SignatureErc6492.wrap({
    data: '0x',
    signature,
    to: '0x0000000000000000000000000000000000000002',
  })
}

/** Returns `signature` in an ERC-8010 wrapper whose authorization delegates to `delegate`. */
function erc8010(
  signature: `0x${string}`,
  delegate: `0x${string}` = '0x0000000000000000000000000000000000000003',
) {
  return SignatureErc8010.wrap({
    authorization: {
      address: delegate,
      chainId: 4217,
      nonce: 0n,
      r: 1n,
      s: 1n,
      yParity: 0,
    },
    signature,
  })
}

/** Returns the results of `verify` for each signature in each mode. */
async function each(
  verify: (
    options: (typeof modes)[number] & { signature: `0x${string}` },
  ) => Promise<boolean>,
) {
  return await Promise.all(
    signatures.flatMap((signature) =>
      modes.map((mode) => verify({ ...mode, signature })),
    ),
  )
}

describe('hash', () => {
  test("refuses the zero address, whose signature the chain's ecrecover forges, before any request", async () => {
    const { accounts, sent } = instance()

    const results = await each((options) =>
      accounts.viem.verifyHash({ ...options, address: zeroAddress, hash }),
    )

    expect({ results: [...new Set(results)], sent }).toMatchInlineSnapshot(`
      {
        "results": [
          false,
        ],
        "sent": [],
      }
    `)
  })

  test('asks the chain for any other address', async () => {
    const { accounts, sent } = instance()

    const result = await accounts.viem.verifyHash({
      address: '0x0000000000000000000000000000000000000001',
      hash,
      signature: signatures[0],
    })

    expect({ result, sent }).toMatchInlineSnapshot(`
      {
        "result": false,
        "sent": [
          "eth_call",
        ],
      }
    `)
  })

  test("refuses an access key's signature that the token does not bind before any request", async () => {
    const { accounts, sent } = instance()
    const address = '0x0000000000000000000000000000000000000001'
    const envelope = await keychain(address)
    // Viem pads a string of an odd number of digits to `0x04…`, which names a keychain envelope.
    const odd = `0x${envelope.slice(3)}` as const
    const attempt = (
      signature: `0x${string}`,
      options: { accessToken?: string | undefined } = {},
    ) =>
      accounts.viem
        .verifyHash({ ...options, address, hash, signature })
        .catch((error: Error) => error.message)
    const accessToken = 'access-token'

    const results = {
      'keychain envelope of an odd number of digits': await attempt(odd, {
        accessToken,
      }),
      'keychain envelope of an odd number of digits without a token':
        await attempt(odd),
      'keychain envelope without a token': await attempt(envelope),
      'keychain envelope in ERC-6492': await attempt(erc6492(envelope), {
        accessToken,
      }),
      'keychain envelope in ERC-8010': await attempt(erc8010(envelope), {
        accessToken,
      }),
      'keychain envelope in ERC-8010 in ERC-6492': await attempt(
        erc6492(erc8010(envelope)),
        { accessToken },
      ),
      'keychain envelope in ERC-6492 without a token': await attempt(
        erc6492(envelope),
      ),
      'pre-authorized signature': await attempt(
        concat([envelope, SignaturePreAuthorized.magicBytes]),
        { accessToken },
      ),
      'three wrappers': await attempt(erc6492(erc8010(erc6492(signatures[0])))),
      'wrapper that does not parse': await attempt(
        concat(['0x00', SignatureErc6492.magicBytes]),
      ),
    }

    expect({ results, sent }).toMatchInlineSnapshot(`
      {
        "results": {
          "keychain envelope in ERC-6492": false,
          "keychain envelope in ERC-6492 without a token": false,
          "keychain envelope in ERC-8010": false,
          "keychain envelope in ERC-8010 in ERC-6492": false,
          "keychain envelope of an odd number of digits": false,
          "keychain envelope of an odd number of digits without a token": false,
          "keychain envelope without a token": false,
          "pre-authorized signature": false,
          "three wrappers": false,
          "wrapper that does not parse": false,
        },
        "sent": [],
      }
    `)
  })

  test("asks the chain for a wrapped signature that is no access key's", async () => {
    const { accounts, sent } = instance()

    const result = await accounts.viem.verifyHash({
      address: '0x0000000000000000000000000000000000000001',
      hash,
      signature: SignatureErc6492.wrap({
        data: '0x',
        signature: signatures[0],
        to: '0x0000000000000000000000000000000000000002',
      }),
    })

    expect({ result, sent }).toMatchInlineSnapshot(`
      {
        "result": false,
        "sent": [
          "eth_call",
        ],
      }
    `)
  })
  test("refuses a keychain type that does not parse for an account without a contract's code", async () => {
    const results = {} as Record<string, unknown>
    for (const [name, code] of [
      ['no code', '0x'],
      [
        'default delegation',
        '0xef01007702c00000000000000000000000000000000000',
      ],
    ] as const) {
      const { accounts, sent } = instance({ code })
      const attempt = (
        signature: `0x${string}`,
        options: { accessToken?: string } = {},
      ) =>
        accounts.viem.verifyHash({
          address: '0x0000000000000000000000000000000000000001',
          hash,
          signature,
          ...options,
        })
      results[name] = {
        bare: await attempt('0x0400', { accessToken: 'access-token' }),
        'in ERC-8010': await attempt(erc8010('0x0300')),
        sent,
      }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "default delegation": {
          "bare": false,
          "in ERC-8010": false,
          "sent": [
            "eth_getCode",
            "eth_getCode",
          ],
        },
        "no code": {
          "bare": false,
          "in ERC-8010": false,
          "sent": [
            "eth_getCode",
            "eth_getCode",
          ],
        },
      }
    `)
  })

  test('judges a wrapped keychain type that does not parse by the code its wrapper gives the account', async () => {
    const attempt = async (signature: `0x${string}`) => {
      const { accounts, sent } = instance({ code: '0x' })
      const result = await accounts.viem.verifyHash({
        address: '0x0000000000000000000000000000000000000001',
        hash,
        signature,
      })
      return { result, sent }
    }

    const results = {
      'ERC-6492 of an account without code': await attempt(erc6492('0x0300')),
      'ERC-8010 to the default delegation': await attempt(
        erc8010('0x0300', '0x7702c00000000000000000000000000000000000'),
      ),
      'ERC-8010 to another delegate': await attempt(erc8010('0x0300')),
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "ERC-6492 of an account without code": {
          "result": false,
          "sent": [
            "eth_getCode",
            "eth_call",
          ],
        },
        "ERC-8010 to another delegate": {
          "result": false,
          "sent": [
            "eth_getCode",
          ],
        },
        "ERC-8010 to the default delegation": {
          "result": false,
          "sent": [],
        },
      }
    `)
  })

  test('asks the contract for a keychain type that does not parse, since its code decides its signatures', async () => {
    const { accounts, sent } = instance({ code: '0x6080' })

    const result = await accounts.viem.verifyHash({
      address: '0x0000000000000000000000000000000000000001',
      hash,
      signature: '0x0400',
    })

    expect({ result, sent }).toMatchInlineSnapshot(`
      {
        "result": false,
        "sent": [
          "eth_getCode",
          "eth_call",
        ],
      }
    `)
  })
})

describe('message', () => {
  test('refuses the zero address before any request', async () => {
    const { accounts, sent } = instance()

    const results = await each((options) =>
      accounts.viem.verifyMessage({
        ...options,
        address: zeroAddress,
        message: 'hello',
      }),
    )

    expect({ results: [...new Set(results)], sent }).toMatchInlineSnapshot(`
      {
        "results": [
          false,
        ],
        "sent": [],
      }
    `)
  })
})

describe('siweMessage', () => {
  test('refuses a message that fails its own checks before reading the signature', async () => {
    const message = createSiweMessage({
      address: '0x0000000000000000000000000000000000000001',
      chainId: 4217,
      domain: 'app.example.com',
      expirationTime: new Date('2026-01-02T00:00:00Z'),
      nonce: 'abcdefgh12345678',
      uri: 'https://app.example.com',
      version: '1',
    })
    const results = {} as Record<string, unknown>
    for (const [name, options] of [
      [
        'other address',
        { address: '0x0000000000000000000000000000000000000002' },
      ],
      ['other domain', { domain: 'other.example.com' }],
      ['other nonce', { nonce: 'other12345678901' }],
      ['other scheme', { scheme: 'http' }],
      ['expired', { time: new Date('2026-01-03T00:00:00Z') }],
      ['no address', { message: message.replace(/^0x[0-9a-fA-F]{40}$/m, '') }],
    ] as const) {
      // A keychain type that does not parse reads the account's code, so a request shows that the
      // call reached the signature.
      const { accounts, sent } = instance({ code: '0x6080' })
      results[name] = {
        result: await accounts.viem.verifySiweMessage({
          message,
          signature: '0x0400',
          time: new Date('2026-01-01T00:00:00Z'),
          ...options,
        }),
        sent,
      }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "expired": {
          "result": false,
          "sent": [],
        },
        "no address": {
          "result": false,
          "sent": [],
        },
        "other address": {
          "result": false,
          "sent": [],
        },
        "other domain": {
          "result": false,
          "sent": [],
        },
        "other nonce": {
          "result": false,
          "sent": [],
        },
        "other scheme": {
          "result": false,
          "sent": [],
        },
      }
    `)
  })

  test('refuses a message that names the zero address before any request', async () => {
    const { accounts, sent } = instance()
    const message = createSiweMessage({
      address: zeroAddress,
      chainId: 4217,
      domain: 'app.example.com',
      nonce: 'abcdefgh12345678',
      uri: 'https://app.example.com',
      version: '1',
    })

    const results = await Promise.all(
      signatures.map((signature) =>
        accounts.viem.verifySiweMessage({ message, signature }),
      ),
    )

    expect({ results: [...new Set(results)], sent }).toMatchInlineSnapshot(`
      {
        "results": [
          false,
        ],
        "sent": [],
      }
    `)
  })

  test("refuses an access key's signature before any request, since the call takes no token", async () => {
    const { accounts, sent } = instance()
    const address = '0x0000000000000000000000000000000000000001'
    const envelope = await keychain(address)
    const message = createSiweMessage({
      address,
      chainId: 4217,
      domain: 'app.example.com',
      nonce: 'abcdefgh12345678',
      uri: 'https://app.example.com',
      version: '1',
    })
    const attempt = (signature: `0x${string}`) =>
      accounts.viem.verifySiweMessage({ message, signature })

    const results = {
      'keychain envelope': await attempt(envelope),
      'keychain envelope in ERC-6492': await attempt(erc6492(envelope)),
      'keychain envelope in ERC-8010 in ERC-6492': await attempt(
        erc6492(erc8010(envelope)),
      ),
      'keychain envelope of an odd number of digits': await attempt(
        `0x${envelope.slice(3)}`,
      ),
      'pre-authorized signature': await attempt(
        concat([envelope, SignaturePreAuthorized.magicBytes]),
      ),
      'three wrappers': await attempt(erc6492(erc8010(erc6492(signatures[0])))),
    }

    expect({ results, sent }).toMatchInlineSnapshot(`
      {
        "results": {
          "keychain envelope": false,
          "keychain envelope in ERC-6492": false,
          "keychain envelope in ERC-8010 in ERC-6492": false,
          "keychain envelope of an odd number of digits": false,
          "pre-authorized signature": false,
          "three wrappers": false,
        },
        "sent": [],
      }
    `)
  })

  test("reads the code of the message's address for a keychain type that does not parse", async () => {
    const results = {} as Record<string, unknown>
    for (const [name, code] of [
      ['no code', '0x'],
      ['contract', '0x6080'],
    ] as const) {
      const { accounts, sent } = instance({ code })
      const message = createSiweMessage({
        address: '0x0000000000000000000000000000000000000001',
        chainId: 4217,
        domain: 'app.example.com',
        nonce: 'abcdefgh12345678',
        uri: 'https://app.example.com',
        version: '1',
      })
      results[name] = {
        result: await accounts.viem.verifySiweMessage({
          message,
          signature: '0x0400',
        }),
        sent,
      }
      if (code === '0x') {
        const wrapped = instance({ code })
        results['ERC-6492 of an account without code'] = {
          result: await wrapped.accounts.viem.verifySiweMessage({
            message,
            signature: erc6492('0x0400'),
          }),
          sent: wrapped.sent,
        }
      }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "ERC-6492 of an account without code": {
          "result": false,
          "sent": [
            "eth_getCode",
            "eth_call",
          ],
        },
        "contract": {
          "result": false,
          "sent": [
            "eth_getCode",
            "eth_call",
          ],
        },
        "no code": {
          "result": false,
          "sent": [
            "eth_getCode",
          ],
        },
      }
    `)
  })

  test('asks the chain for a message that names any other address', async () => {
    const { accounts, sent } = instance()
    const message = createSiweMessage({
      address: '0x0000000000000000000000000000000000000001',
      chainId: 4217,
      domain: 'app.example.com',
      nonce: 'abcdefgh12345678',
      uri: 'https://app.example.com',
      version: '1',
    })

    const result = await accounts.viem.verifySiweMessage({
      message,
      signature: signatures[0],
    })

    expect({ result, sent }).toMatchInlineSnapshot(`
      {
        "result": false,
        "sent": [
          "eth_call",
        ],
      }
    `)
  })
})

describe('typedData', () => {
  test('refuses the zero address before any request', async () => {
    const { accounts, sent } = instance()

    const results = await each((options) =>
      accounts.viem.verifyTypedData({
        ...options,
        address: zeroAddress,
        domain: { chainId: 4217, name: 'Example' },
        message: { contents: 'hello' },
        primaryType: 'Mail',
        types: { Mail: [{ name: 'contents', type: 'string' }] },
      }),
    )

    expect({ results: [...new Set(results)], sent }).toMatchInlineSnapshot(`
      {
        "results": [
          false,
        ],
        "sent": [],
      }
    `)
  })
})
