/**
 * Runs the `redirect` plugin with `open` and without a server: the URL and the redirect URI that `open`
 * receives.
 * @module
 */
import { PGlite } from '@electric-sql/pglite'
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { promisify } from 'node:util'
import { Base64, PublicKey, Secp256k1 } from 'ox'
import { Account } from 'viem/tempo'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import { createActor, fromCallback, waitFor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import * as Accounts from '../Accounts.js'
import * as DeviceStore from '../internal/DeviceStore.js'
import type * as Permissions from '../Permissions.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { redirect } from './index.js'
import { machines } from './redirect.js'

describe('redirect', () => {
  test('login answers a signed-out page request with the sign-in of the instance’s Tempo ID, and refuses outside a page without a request', () => {
    const accounts = Accounts.create({
      clientId: 'tempo-wallet',
      plugins: [redirect({ par: true })],
      url: 'https://id.example.org',
    })
    // A later change of `url` reaches `login`, also with `par`, which copies the configuration.
    accounts.config.url = 'https://id.tempo.xyz'
    const request = (cookie?: string) =>
      new Request('https://wallet.tempo.xyz/activity', {
        headers: {
          ...(cookie ? { cookie } : {}),
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
        },
      })

    const response = accounts.redirect.login(request())
    const location = new URL(response?.headers.get('location') ?? '')
    const page = (() => {
      try {
        accounts.redirect.login()
        return 'left'
      } catch (error) {
        return error instanceof Error
          ? `${error.name}: ${error.message}`
          : error
      }
    })()

    // A request of another Fetch implementation passes no `instanceof Request` check.
    const foreign = request()
    const shaped = accounts.redirect.login({
      headers: foreign.headers,
      method: foreign.method,
      url: foreign.url,
    } as Request)

    expect({
      foreign: shaped?.status,
      hinted: accounts.redirect.login(request('tempo-id-signed-in=1')),
      location: `${location.origin}${location.pathname}`,
      page,
      returnTo: location.searchParams.get('return_to'),
      status: response?.status,
    }).toMatchInlineSnapshot(`
      {
        "foreign": 302,
        "hinted": undefined,
        "location": "https://id.tempo.xyz/i/session/handoff",
        "page": "TypeError: Missing page: the sign-in returns to a page. Pass the page request on a server, or sign in with \`redirect.signIn\` and \`open\`.",
        "returnTo": "https://wallet.tempo.xyz/activity",
        "status": 302,
      }
    `)
  })

  test('refuses a sign-in without open outside a page before it writes the pending redirect to the store', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-cli',
      // Without `open`, the plugin leaves the page, and Node holds no page to leave.
      plugins: [redirect()],
      redirectUri: 'com.example.app:/callback',
      store: Store.file(path),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.redirect
      .signIn({ accessKey: false })
      .catch((error: unknown) => error)

    expect(
      error instanceof Error ? `${error.name}: ${error.message}` : error,
    ).toMatchInlineSnapshot(
      `"TypeError: Missing \`open\`: outside a page, a redirect has no page to leave. Pass \`open\` to the plugin, to show the sign-in URL, such as in a system browser."`,
    )
    // The store keeps no PKCE verifier of a redirect that never leaves.
    expect(Fs.readdirSync(directory)).toMatchInlineSnapshot(`[]`)
  })

  test('refuses a sign-in without open in React Native, whose window holds no page, before it writes the pending redirect to the store', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    // The program runs in a process of its own with the one global of React Native that Node lacks:
    // `window`, the global object, without `document` or `location`. Node defines neither, so
    // only this global tells a page check by `window` from one by `document`.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Accounts from '../Accounts.ts'",
          "import * as Store from '../Store.ts'",
          "import { redirect } from './index.ts'",
          'globalThis.window = globalThis',
          'const accounts = Accounts.create({',
          '  chain: 42431,',
          "  clientId: 'example-mobile',",
          '  plugins: [redirect()],',
          "  redirectUri: 'com.example.app:/callback',",
          `  store: Store.file(${JSON.stringify(path)}),`,
          "  url: 'http://127.0.0.1:9',",
          '})',
          'const error = await accounts.redirect.signIn({ accessKey: false }).catch((error) => error)',
          'console.log(JSON.stringify(`${error.name}: ${error.message}`))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text },
    )

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(
      `"TypeError: Missing \`open\`: outside a page, a redirect has no page to leave. Pass \`open\` to the plugin, to show the sign-in URL, such as in a system browser."`,
    )
    // The store keeps no PKCE verifier of a redirect that never leaves.
    expect(Fs.readdirSync(directory)).toMatchInlineSnapshot(`[]`)
  }, 20_000)

  test('requests an access key of 5 OUSD for a day without `accessKey`, a day of expiry for one without `expiry`, and none for `accessKey: false` or a sign-in with a challenge', async () => {
    /** Returns the key authorization that a sign-in of an instance with `accessKey` requests. */
    async function requested(
      accessKey: Accounts.create.Options['accessKey'],
      challenge?: string,
    ) {
      const urls: string[] = []
      const accounts = Accounts.create({
        accessKey,
        chain: 42431,
        clientId: 'example-mobile',
        plugins: [
          redirect({
            open(url) {
              urls.push(url)
              return Promise.resolve(undefined)
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store: Store.memory(),
        url: 'http://127.0.0.1:9',
      })
      const start = Math.floor(Date.now() / 1000)
      await accounts.redirect.signIn(challenge ? { challenge } : {})
      const encoded = new URL(urls[0]!).searchParams.get('key_authorization')
      if (!encoded) return null
      const { expiry, limits } = JSON.parse(
        Buffer.from(encoded, 'base64url').toString(),
      ) as { expiry: number; limits?: unknown }
      return { expiresIn: expiry - start, limits }
    }

    const results = {
      absent: await requested(undefined),
      challenge: await requested(undefined, 'Sign in to Example'),
      disabled: await requested(false),
      withoutExpiry: await requested({
        limits: [{ limit: '20', token: 'pathusd' }],
      }),
    }

    // A second can pass between the sign-in's start and its request.
    expect([86400, 86401]).toContain(results.absent?.expiresIn)
    expect([86400, 86401]).toContain(results.withoutExpiry?.expiresIn)
    expect({
      absent: results.absent?.limits,
      challenge: results.challenge,
      disabled: results.disabled,
      withoutExpiry: results.withoutExpiry?.limits,
    }).toMatchInlineSnapshot(`
      {
        "absent": [
          {
            "limit": "0x4c4b40",
            "token": "0x20c0000000000000000000006a37DA5C996874BE",
          },
        ],
        "challenge": null,
        "disabled": null,
        "withoutExpiry": [
          {
            "limit": "0x1312d00",
            "token": "0x20C0000000000000000000000000000000000000",
          },
        ],
      }
    `)
  })

  test('reads the access key on the stored chain for a system browser sign-in', async () => {
    const reads: number[] = []
    const limits: string[] = []
    const memory = Store.memory()
    let markers = 0
    const store = Store.from({
      ...memory,
      getItem(key) {
        if (key.startsWith('tempo-id:signed-out:')) markers++
        return memory.getItem(key)
      },
    })
    const options = {
      chain: 4217,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            const encoded = new URL(url).searchParams.get('key_authorization')!
            const authorization = JSON.parse(
              Buffer.from(encoded, 'base64url').toString(),
            ) as {
              limits: { limit: string }[]
            }
            limits.push(authorization.limits[0]!.limit)
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    } satisfies Accounts.create.Options
    await Accounts.create(options).switchChain({ chainId: 42431 })
    const accounts = Accounts.create({
      ...options,
      accessKey: (): Permissions.Permissions => {
        const chain = accounts.chain.get()
        reads.push(chain)
        const limit = chain === 42431 ? '1' : '100'
        return { expiry: '1d', limits: [{ limit, token: 'ousd' }] }
      },
    })

    await Promise.all([accounts.redirect.signIn(), accounts.redirect.signIn()])

    expect({ limits, markers, reads }).toMatchInlineSnapshot(`
      {
        "limits": [
          "0xf4240",
        ],
        "markers": 1,
        "reads": [
          42431,
          42431,
        ],
      }
    `)
  })

  test('keeps default permissions on their selected chain beside an explicit request for equal permissions', async () => {
    const flag = Promise.withResolvers<void>()
    const memory = Store.memory()
    const limit: Permissions.Limit = { limit: '1', token: 'ousd' }
    const reads: number[] = []
    const requests: { chainId: string; limit: string }[] = []
    const accounts = Accounts.create({
      accessKey: (): Permissions.Permissions => {
        const chain = accounts.chain.get()
        reads.push(chain)
        return { expiry: '1d', limits: [limit] }
      },
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            const encoded = new URL(url).searchParams.get('key_authorization')!
            const { chainId, limits } = JSON.parse(
              Buffer.from(encoded, 'base64url').toString(),
            ) as { chainId: string; limits: { limit: string }[] }
            requests.push({ chainId, limit: limits[0]!.limit })
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.from({
        ...memory,
        async getItem(key) {
          if (key.startsWith('tempo-id:signed-out:')) await flag.promise
          return memory.getItem(key)
        },
      }),
      url: 'http://127.0.0.1:9',
    })

    const explicit = accounts.redirect.signIn({
      accessKey: { expiry: '1d', limits: [{ limit: '1', token: 'ousd' }] },
    })
    const pending = accounts.redirect.signIn()
    await expect.poll(() => reads.length).toBe(1)
    limit.limit = '100'
    await accounts.switchChain({ chainId: 4217 })
    flag.resolve()
    await Promise.all([explicit, pending])

    expect({
      reads,
      requests: requests.sort((a, b) => a.chainId.localeCompare(b.chainId)),
    }).toMatchInlineSnapshot(`
      {
        "reads": [
          42431,
        ],
        "requests": [
          {
            "chainId": "0x1079",
            "limit": "0xf4240",
          },
          {
            "chainId": "0xa5bf",
            "limit": "0xf4240",
          },
        ],
      }
    `)
  })

  test('reads a distinct sign-in’s login hint beside the pending chain selection', async () => {
    const chain = Promise.withResolvers<void>()
    const memory = Store.memory()
    const hints: (string | null)[] = []
    let reads = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            hints.push(new URL(url).searchParams.get('login_hint'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.from({
        ...memory,
        async getItem(key) {
          if (key.endsWith(':chain')) await chain.promise
          if (key.startsWith('tempo-id:login-hint:')) reads++
          return memory.getItem(key)
        },
      }),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn({
      challenge: 'first',
      loginHint: 'alice@example.com',
    })
    const second = accounts.redirect.signIn({ challenge: 'second' })
    const beforeSelection = reads
    chain.resolve()
    await Promise.all([first, second])

    expect({
      beforeSelection,
      hints: hints.sort((a, b) => String(a).localeCompare(String(b))),
      reads,
    }).toMatchInlineSnapshot(`
      {
        "beforeSelection": 1,
        "hints": [
          "alice@example.com",
          null,
        ],
        "reads": 1,
      }
    `)
  })

  test('reads a peer’s sign-out before a distinct silent sign-in while the first request is pending', async () => {
    const chain = Promise.withResolvers<void>()
    const firstRead = Promise.withResolvers<void>()
    let cold = true
    const memory = Store.memory()
    const prompts: (string | null)[] = []
    const reads: string[] = []
    const store = Store.from({
      async getItem(key) {
        // Hold the first response, not the state of the store: a peer can still write to it.
        const value = memory.getItem(key)
        if (key.endsWith(':chain') && cold) {
          cold = false
          await chain.promise
        }
        const entry = key.split(':')[1]!
        if (entry === 'signed-out' || entry === 'signed-out-answered') {
          const first = !reads.includes(entry)
          reads.push(entry)
          if (first) await firstRead.promise
        }
        return value
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const options = {
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    } satisfies Accounts.create.Options
    const peer = Accounts.create(options)
    const accounts = Accounts.create(options)

    const first = accounts.redirect.signIn({ accessKey: false })
    await peer.signOut()
    const silent = accounts.redirect.signIn({ prompt: 'none' })
    chain.resolve()
    firstRead.resolve()
    await Promise.all([first, silent])

    expect({ prompts, reads }).toMatchInlineSnapshot(`
      {
        "prompts": [
          null,
        ],
        "reads": [
          "signed-out",
          "signed-out-answered",
          "signed-out",
          "signed-out-answered",
        ],
      }
    `)
  })

  test('joins the original cold sign-in when a retry starts outside its join interval', async () => {
    const chain = Promise.withResolvers<void>()
    const memory = Store.memory()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.from({
        ...memory,
        async getItem(key) {
          if (key.endsWith(':chain')) await chain.promise
          return memory.getItem(key)
        },
      }),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn()
    const second = accounts.redirect.signIn()
    const at = Date.now()
    await expect
      .poll(() => Date.now() - at, { interval: 100, timeout: 3000 })
      .toBeGreaterThanOrEqual(1000)
    const retry = accounts.redirect.signIn()
    chain.resolve()
    await Promise.all([first, second, retry])

    expect(opens).toMatchInlineSnapshot(`2`)
  })

  test('keeps each account named by the default addressed access key', async () => {
    const accountsNamed = [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222',
    ] as const
    const requests: { account: string; keyType: string; witness: string }[] = []
    let reads = 0
    const accounts = Accounts.create({
      accessKey() {
        const access = accountsNamed[reads++]!
        const permissions = {
          address: '0x3333333333333333333333333333333333333333',
          expiry: '1d',
          limits: [{ limit: '1', token: 'ousd' }],
        } satisfies Permissions.WithAddress
        Object.setPrototypeOf(permissions, {
          get access() {
            return access
          },
          type: 'p256',
          witness: `0x${'44'.repeat(32)}`,
        })
        return permissions
      },
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            const encoded = new URL(url).searchParams.get('key_authorization')!
            const { account, keyType, witness } = JSON.parse(
              Buffer.from(encoded, 'base64url').toString(),
            ) as (typeof requests)[number]
            requests.push({ account, keyType, witness })
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    await Promise.all([accounts.redirect.signIn(), accounts.redirect.signIn()])

    expect(requests.sort((a, b) => a.account.localeCompare(b.account)))
      .toMatchInlineSnapshot(`
        [
          {
            "account": "0x1111111111111111111111111111111111111111",
            "keyType": "p256",
            "witness": "0x4444444444444444444444444444444444444444444444444444444444444444",
          },
          {
            "account": "0x2222222222222222222222222222222222222222",
            "keyType": "p256",
            "witness": "0x4444444444444444444444444444444444444444444444444444444444444444",
          },
        ]
      `)
  })

  test('uses the default access key’s signer before its public key', async () => {
    const account = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), {
      access: '0x1111111111111111111111111111111111111111',
    })
    const publicKey = PublicKey.toHex(
      Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
    )
    const requests: { owner: string; signer: boolean }[] = []
    const accounts = Accounts.create({
      accessKey: () => ({
        account,
        expiry: '1d',
        limits: [{ limit: '1', token: 'ousd' }],
        publicKey,
      }),
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            const encoded = new URL(url).searchParams.get('key_authorization')!
            const authorization = JSON.parse(
              Buffer.from(encoded, 'base64url').toString(),
            ) as { account: string; address: string }
            requests.push({
              owner: authorization.account,
              signer: authorization.address === account.accessKeyAddress,
            })
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    await accounts.redirect.signIn()

    expect(requests).toMatchInlineSnapshot(`
      [
        {
          "owner": "0x1111111111111111111111111111111111111111",
          "signer": true,
        },
      ]
    `)
  })

  test('reads the access key once for a system browser sign-in', async () => {
    let reads = 0
    let opens = 0
    const accounts = Accounts.create({
      accessKey: () => {
        reads++
        return { expiry: '1d', limits: [{ limit: '100', token: 'ousd' }] }
      },
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    await accounts.redirect.signIn()

    expect({ opens, reads }).toMatchInlineSnapshot(`
      {
        "opens": 1,
        "reads": 1,
      }
    `)
  })

  test('joins a second sign-in that starts while open shows the first, such as a double tap, so the system browser opens once', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            // The system browser shows one sign-in at a time: `expo-web-browser` rejects a second
            // one while the first shows.
            if (opens > 1)
              return Promise.reject(
                new Error('Another web browser is already open'),
              )
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const settled = Promise.allSettled([
      accounts.redirect.signIn(),
      accounts.redirect.signIn(),
    ])
    await expect.poll(() => opens).toBe(1)
    dismissed.resolve(undefined)
    const results = await settled

    expect({ opens, results }).toMatchInlineSnapshot(`
      {
        "opens": 1,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('opens a sign-in of its own for a second sign-in with a function as accessKey, whose result may change at each call', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const accessKey = (): Permissions.Permissions => ({
      expiry: '1d',
      limits: [{ limit: '100', token: 'ousd' }],
    })

    const first = accounts.redirect.signIn({ accessKey })
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn({ accessKey })
    await expect.poll(() => opens).toBe(2)
    dismissed.resolve(undefined)

    expect(await Promise.allSettled([first, second])).toMatchInlineSnapshot(`
      [
        {
          "status": "fulfilled",
          "value": undefined,
        },
        {
          "status": "fulfilled",
          "value": undefined,
        },
      ]
    `)
  })

  test("opens a sign-in of its own for a second sign-in after the instance's accessKey function returns other permissions", async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let limit: `${number}` = '100'
    let opens = 0
    const accounts = Accounts.create({
      accessKey: (): Permissions.Permissions => ({
        expiry: '1d',
        limits: [{ limit, token: 'ousd' }],
      }),
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(1)
    limit = '200'
    const second = accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(2)
    dismissed.resolve(undefined)

    expect({
      opens,
      results: await Promise.allSettled([first, second]),
    }).toMatchInlineSnapshot(`
      {
        "opens": 2,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('opens a sign-in of its own for a second sign-in whose limit is a string with the text of the first one’s bigint', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn({
      accessKey: { expiry: '1d', limits: [{ limit: 5000000n, token: 'ousd' }] },
    })
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn({
      accessKey: {
        expiry: '1d',
        // An app that passes an unchecked string, such as from a form.
        limits: [{ limit: '5000000#__bigint' as `${number}`, token: 'ousd' }],
      },
    })
    const settled = await Promise.allSettled([second])
    dismissed.resolve(undefined)
    await first

    expect({ opens, settled }).toMatchInlineSnapshot(`
      {
        "opens": 1,
        "settled": [
          {
            "reason": [Permissions.InvalidLimitError: Invalid limit "5000000#__bigint": a decimal limit holds only digits and one ".", such as "10" or "0.5". Pass the limit without an exponent, or in base units as a bigint.],
            "status": "rejected",
          },
        ],
      }
    `)
  })

  test("joins a second sign-in with accessKey false, and reads no default of the instance's accessKey function", async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    let reads = 0
    const accounts = Accounts.create({
      accessKey: (): Permissions.Permissions => {
        reads++
        throw new Error('No default access key.')
      },
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn({ accessKey: false })
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn({ accessKey: false })
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([first, second])

    expect({ opens, reads, results }).toMatchInlineSnapshot(`
      {
        "opens": 1,
        "reads": 0,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('joins a second sign-in whose accessKey holds the same permissions with its keys in another order', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn({
      accessKey: { expiry: '1d', limits: [{ limit: '100', token: 'ousd' }] },
    })
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn({
      accessKey: { limits: [{ token: 'ousd', limit: '100' }], expiry: '1d' },
    })
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([first, second])

    expect({ opens, results }).toMatchInlineSnapshot(`
      {
        "opens": 1,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('opens a sign-in of its own after a second, for an open that never settles when the user closes the browser', async () => {
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            // An `open` that cannot tell when the user closes the browser.
            if (opens === 1) return new Promise<undefined>(() => {})
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    void accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(1)
    const at = Date.now()
    await expect
      .poll(() => Date.now() - at, { interval: 100, timeout: 3000 })
      .toBeGreaterThanOrEqual(1000)
    const result = await accounts.redirect.signIn()

    expect({ opens, result }).toMatchInlineSnapshot(`
      {
        "opens": 2,
        "result": undefined,
      }
    `)
  })

  test('joins the latest sign-in for a repeat of its parameters, while an earlier sign-in of other parameters is pending', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens === 1) return new Promise<undefined>(() => {})
            if (opens === 2) return dismissed.promise
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    void accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(1)
    const latest = accounts.redirect.signIn({ accessKey: false })
    await expect.poll(() => opens).toBe(2)
    const repeat = accounts.redirect.signIn({ accessKey: false })
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([latest, repeat])

    expect({ opens, results }).toMatchInlineSnapshot(`
      {
        "opens": 2,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('opens a sign-in of its own for a second sign-in whose accessKey holds its permissions only on its prototype', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    // Each object holds no own property, so its permissions come only from its prototype.
    const grant = (expiry: '1h' | '7d'): Permissions.Permissions =>
      Object.create({ expiry, limits: [{ limit: '100', token: 'ousd' }] })

    const first = accounts.redirect.signIn({ accessKey: grant('1h') })
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn({ accessKey: grant('7d') })
    await expect.poll(() => opens).toBe(2)
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([first, second])

    expect({ opens, results }).toMatchInlineSnapshot(`
      {
        "opens": 2,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('joins a second sign-in whose accessKey is undefined, as one without accessKey', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn({ accessKey: undefined })
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([first, second])

    expect({ opens, results }).toMatchInlineSnapshot(`
      {
        "opens": 1,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('opens a sign-in of its own for a second sign-in after the app changes its redirectUri', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(1)
    accounts.config.redirectUri = 'com.example.app:/other'
    const second = accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(2)
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([first, second])

    expect({ opens, results }).toMatchInlineSnapshot(`
      {
        "opens": 2,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('reads each value of the parameters once for a sign-in that joins another', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    let reads = 0
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })
    const parameters = (): redirect.signIn.Parameters => ({
      get accessKey() {
        reads++
        return false as const
      },
    })

    const first = accounts.redirect.signIn(parameters())
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn(parameters())
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([first, second])

    expect({ opens, reads, results }).toMatchInlineSnapshot(`
      {
        "opens": 1,
        "reads": 2,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('joins a second sign-in while open shows the first on the stored chain selection, which differs from the configured chain', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    let opens = 0
    const store = Store.memory()
    const options = {
      chain: 4217,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open() {
            opens++
            if (opens > 1)
              return Promise.reject(
                new Error('Another web browser is already open'),
              )
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    } satisfies Accounts.create.Options
    await Accounts.create(options).switchChain({ chainId: 42431 })
    const accounts = Accounts.create(options)

    // The second sign-in starts once the first loads the stored selection and opens.
    const first = accounts.redirect.signIn()
    await expect.poll(() => opens).toBe(1)
    const second = accounts.redirect.signIn()
    dismissed.resolve(undefined)
    const results = await Promise.allSettled([first, second])

    expect({
      chainId: accounts.chain.get(),
      opens,
      results,
    }).toMatchInlineSnapshot(`
      {
        "chainId": 42431,
        "opens": 1,
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test('opens a sign-in of its own, with prompt=login, for a sign-in after a sign-out while open shows an earlier one', async () => {
    const dismissed = Promise.withResolvers<undefined>()
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            if (prompts.length > 1) return Promise.resolve(undefined)
            return dismissed.promise
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const first = accounts.redirect.signIn({ accessKey: false })
    await expect.poll(() => prompts.length).toBe(1)
    await accounts.signOut()
    const second = accounts.redirect.signIn({ accessKey: false })
    await expect.poll(() => prompts.length).toBe(2)
    dismissed.resolve(undefined)

    expect({
      prompts,
      results: await Promise.allSettled([first, second]),
    }).toMatchInlineSnapshot(`
      {
        "prompts": [
          null,
          "login",
        ],
        "results": [
          {
            "status": "fulfilled",
            "value": undefined,
          },
          {
            "status": "fulfilled",
            "value": undefined,
          },
        ],
      }
    `)
  })

  test("passes open the redirect URI of the sign-in URL, which an option of Accounts.create sets over a preset's", async () => {
    const opened: Opened[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        // A preset, such as `expo`, sets a redirect URI, which the option below overrides.
        Plugin.from({
          config: () => ({ redirectUri: 'com.example.app:/callback' }),
          id: 'preset',
        }),
        redirect({
          open(url, options) {
            opened.push({
              options,
              redirectUri: new URL(url).searchParams.get('redirect_uri'),
            })
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app.dev:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.redirect.signIn({ accessKey: false })

    expect(session).toMatchInlineSnapshot(`undefined`)
    expect(opened).toMatchInlineSnapshot(`
      [
        {
          "options": {
            "redirectUri": "com.example.app.dev:/callback",
          },
          "redirectUri": "com.example.app.dev:/callback",
        },
      ]
    `)
  })

  test('signIn with open throws the reason of an access key that Tempo ID refuses before its page, such as for a token that the chain does not list', async () => {
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url, options) {
            const callback = new URL(options.redirectUri)
            callback.searchParams.set('error', 'invalid_authorization_details')
            callback.searchParams.set(
              'error_description',
              'Unsupported token on chain 42431: 0x20c00000000000000000000000000000000000ff. Use a supported token, such as OUSD.',
            )
            callback.searchParams.set(
              'state',
              new URL(url).searchParams.get('state')!,
            )
            return Promise.resolve(callback.href)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const error = await accounts.redirect
      .signIn({
        accessKey: {
          expiry: '1d',
          limits: [
            { limit: 1n, token: '0x20c00000000000000000000000000000000000ff' },
          ],
        },
      })
      .catch((error: unknown) => error as Accounts.RequestError)

    const { code, field, message, name, reason, status } =
      error as Accounts.RequestError
    expect({ code, field, message, name, reason, status })
      .toMatchInlineSnapshot(`
      {
        "code": "invalid_authorization_details",
        "field": "key_authorization.limits",
        "message": "Unsupported token on chain 42431: 0x20c00000000000000000000000000000000000ff. Use a supported token, such as OUSD.",
        "name": "Accounts.RequestError",
        "reason": "unsupported_token",
        "status": 0,
      }
    `)
  })

  test("sends the sign-in's loginHint as login_hint, over the saved session's email", async () => {
    const hints: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            hints.push(new URL(url).searchParams.get('login_hint'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    // A refused refresh ended the session, so only the app holds the user's email.
    await accounts.redirect.signIn({
      accessKey: false,
      loginHint: 'alice@example.com',
    })
    await accounts.redirect.signIn({ accessKey: false })

    expect(hints).toMatchInlineSnapshot(`
      [
        "alice@example.com",
        null,
      ]
    `)
  })

  test("reads the stored chain selection, the saved session, the login hint, the sign-out flag, its answer on a store without update, and the session's sign-out marks in one store round before open", async () => {
    const memory = Store.memory()
    // Each read records the reads in flight when it starts, so sequential reads record 0.
    const reads: string[] = []
    let inFlight = 0
    const store = Store.from({
      async getItem(key) {
        reads.push(
          `${key.split(':')[1]}${key.slice(key.lastIndexOf(']') + 1)} ${inFlight}`,
        )
        inFlight++
        try {
          return await memory.getItem(key)
        } finally {
          inFlight--
        }
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [redirect({ open: () => Promise.resolve(undefined) })],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })

    await accounts.redirect.signIn({ accessKey: false })

    expect(reads).toMatchInlineSnapshot(`
      [
        "session:chain 0",
        "session 1",
        "login-hint 2",
        "signed-out 3",
        "signed-out-answered 4",
        "session:signed-out 5",
        "session:signed-out:logout 6",
      ]
    `)
  })

  test.each([undefined, 'next@example.com'])(
    'uses only the explicit login hint (%s) when a sign-in starts in the same tick as a sign-out',
    async (loginHint) => {
      const store = Store.memory()
      await store.setItem(
        'tempo-id:login-hint:["http://127.0.0.1:9","example-mobile"]',
        'user@example.com',
      )
      const hints: (string | null)[] = []
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        plugins: [
          Plugin.from({
            config: () => ({ redirectUri: 'com.example.app:/callback' }),
            id: 'preset',
          }),
          redirect({
            open(url) {
              hints.push(new URL(url).searchParams.get('login_hint'))
              return Promise.resolve(undefined)
            },
          }),
        ],
        store,
        url: 'http://127.0.0.1:9',
      })

      await Promise.all([
        accounts.signOut(),
        accounts.redirect.signIn({ accessKey: false, loginHint }),
      ])

      if (loginHint)
        expect(hints).toMatchInlineSnapshot(`
      [
        "next@example.com",
      ]
    `)
      else
        expect(hints).toMatchInlineSnapshot(`
      [
        null,
      ]
    `)
    },
  )

  test.each(['before', 'during'] as const)(
    'drops the saved hint when sign-out starts %s the sign-in reads',
    async (when) => {
      const memory = Store.memory()
      const key = 'tempo-id:login-hint:["http://127.0.0.1:9","example-mobile"]'
      await memory.setItem(key, 'previous@example.com')
      const read = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const hook = Promise.withResolvers<void>()
      const hints: (string | null)[] = []
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        plugins: [
          Plugin.from({
            actions: (context) => ({ ended: context.session.ended }),
            hooks: { beforeSignOut: () => hook.promise },
            id: 'preset',
          }),
          redirect({
            open(url) {
              hints.push(new URL(url).searchParams.get('login_hint'))
              return Promise.resolve(undefined)
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store: Store.from({
          ...memory,
          async getItem(name) {
            const value = await memory.getItem(name)
            if (name === key) {
              read.resolve()
              await resume.promise
            }
            return value
          },
        }),
        url: 'http://127.0.0.1:9',
      })

      const before = when === 'before' ? accounts.signOut() : undefined
      if (before) await accounts.preset.ended()
      const signIn = accounts.redirect.signIn({ accessKey: false })
      await read.promise
      const signOut = before ?? accounts.signOut()
      resume.resolve()
      try {
        await signIn
      } finally {
        hook.resolve()
        await signOut
      }

      expect(hints).toMatchInlineSnapshot(`
        [
          null,
        ]
      `)
    },
  )

  test.each(['client assertion', 'push'] as const)(
    'opens only the current request when sign-out starts during the %s',
    async (phase) => {
      const held = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const hints: (string | null)[] = []
      const opened: (string | null)[] = []
      const server = Http.createServer((request, response) => {
        const chunks: string[] = []
        request
          .setEncoding('utf8')
          .on('data', (chunk: string) => chunks.push(chunk))
        request.on('end', () => {
          hints.push(new URLSearchParams(chunks.join('')).get('login_hint'))
          const send = () => {
            response.setHeader('content-type', 'application/json')
            response.end(
              JSON.stringify({
                expires_in: 60,
                request_uri: `urn:request:${hints.length}`,
              }),
            )
          }
          if (phase === 'push' && hints.length === 1) {
            held.resolve()
            // The test releases the first response after sign-out starts.
            void resume.promise.then(send)
          } else send()
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )

      try {
        const address = server.address()
        if (!address || typeof address === 'string')
          throw new Error('Missing port')
        const url = `http://127.0.0.1:${address.port}`
        const store = Store.memory()
        await store.setItem(
          `tempo-id:login-hint:${JSON.stringify([url, 'example-mobile'])}`,
          'previous@example.com',
        )
        const accounts = Accounts.create({
          chain: 42431,
          clientAssertion: async () => {
            if (phase === 'client assertion') {
              held.resolve()
              await resume.promise
            }
            return 'assertion'
          },
          clientId: 'example-mobile',
          plugins: [
            redirect({
              open(url) {
                opened.push(new URL(url).searchParams.get('request_uri'))
                return Promise.resolve(undefined)
              },
              par: true,
            }),
          ],
          redirectUri: 'com.example.app:/callback',
          store,
          url,
        })
        const signingIn = accounts.redirect.signIn({ accessKey: false })
        await held.promise
        const signingOut = accounts.signOut()
        resume.resolve()
        await Promise.all([signingIn, signingOut])

        if (phase === 'client assertion')
          expect({ hints, opened }).toMatchInlineSnapshot(`
            {
              "hints": [
                null,
              ],
              "opened": [
                "urn:request:1",
              ],
            }
          `)
        else
          expect({ hints, opened }).toMatchInlineSnapshot(`
            {
              "hints": [
                "previous@example.com",
                null,
              ],
              "opened": [
                "urn:request:2",
              ],
            }
          `)
      } finally {
        resume.resolve()
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  test('requests prompt=login for a sign-in that starts in the same tick as a sign-out, after a preset', async () => {
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        // A preset, such as `expo`, comes before `redirect`, so its sign-out hook runs later.
        Plugin.from({
          config: () => ({ redirectUri: 'com.example.app:/callback' }),
          id: 'preset',
        }),
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const signedOut = accounts.signOut()
    await accounts.redirect.signIn({ accessKey: false })
    await signedOut

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
      ]
    `)
  })
  test('requests prompt=login for a sign-in that starts in the same tick as a sign-out whose earlier hook is still pending', async () => {
    const prompts: (string | null)[] = []
    const hook = Promise.withResolvers<void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        // The hook of an earlier plugin holds the hook of `redirect` until the sign-in opens.
        Plugin.from({
          hooks: { beforeSignOut: () => hook.promise },
          id: 'pending',
        }),
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const signedOut = accounts.signOut()
    await accounts.redirect.signIn({ accessKey: false })
    hook.resolve()
    await signedOut

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
      ]
    `)
  })
  test("sends no login_hint after a sign-out that ends the session before the plugin's sign-in hook runs", async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","example-mobile",42431]'
    const store = Store.memory()
    const hints: (string | null)[] = []
    const held = Promise.withResolvers<void>()
    const hook = Promise.withResolvers<void>()
    const ran = Promise.withResolvers<void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        // The hook of an earlier plugin holds the hook of `redirect` until after the sign-out.
        Plugin.from({
          hooks: {
            afterSignIn: () => {
              held.resolve()
              return hook.promise
            },
          },
          id: 'pending',
        }),
        redirect({
          open(url) {
            hints.push(new URL(url).searchParams.get('login_hint'))
            return Promise.resolve(undefined)
          },
        }),
        Plugin.from({
          actions: (context) => ({
            reload: () => context.session.reload({ hooks: true }),
          }),
          hooks: { afterSignIn: () => ran.resolve() },
          id: 'last',
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()
    // Another context signs the user in, and the instance adopts the session.
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    await accounts.last.reload()
    await held.promise
    await accounts.signOut().catch(() => undefined)
    hook.resolve()
    await ran.promise

    await accounts.redirect.signIn({ accessKey: false })

    expect(hints).toMatchInlineSnapshot(`
      [
        null,
      ]
    `)
  })

  test('sends the stored email of the last signed-in user as login_hint without a session, and none after signOut', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:login-hint:["http://127.0.0.1:9","example-mobile"]',
      'user@example.com',
    )
    const requests: { hint: string | null; prompt: string | null }[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            const { searchParams } = new URL(url)
            requests.push({
              hint: searchParams.get('login_hint'),
              prompt: searchParams.get('prompt'),
            })
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })

    await accounts.redirect.signIn({ accessKey: false })
    await accounts.signOut()
    await accounts.redirect.signIn({ accessKey: false })

    expect(requests).toMatchInlineSnapshot(`
      [
        {
          "hint": "user@example.com",
          "prompt": null,
        },
        {
          "hint": null,
          "prompt": "login",
        },
      ]
    `)
  })

  test('removes the stored email in one store call for each sign-out', async () => {
    const memory = Store.memory()
    const removals: string[] = []
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      async removeItem(key) {
        removals.push(key.split(':')[1]!)
        await memory.removeItem(key)
      },
      setItem: (key, value) => memory.setItem(key, value),
    })
    await store.setItem(
      'tempo-id:login-hint:["http://127.0.0.1:9","example-mobile"]',
      'user@example.com',
    )
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [redirect({ open: () => Promise.resolve(undefined) })],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })

    await accounts.signOut()

    expect(removals.filter((key) => key === 'login-hint'))
      .toMatchInlineSnapshot(`
        [
          "login-hint",
        ]
      `)
  })

  test('joins silent sign-ins without reading the default access key, also after sign-out', async () => {
    let opens = 0
    let reads = 0
    const accounts = Accounts.create({
      accessKey: () => ({
        expiry: '1d',
        limits: [{ limit: `${++reads}`, token: 'ousd' }],
      }),
      chain: 42431,
      clientId: 'example-web',
      plugins: [
        redirect({
          open() {
            opens++
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'https://app.example/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    await Promise.all([
      accounts.redirect.signIn({ prompt: 'none' }),
      accounts.redirect.signIn({ prompt: 'none' }),
    ])
    await accounts.signOut()
    await accounts.redirect.signIn({ prompt: 'none' })

    expect(opens).toMatchInlineSnapshot(`1`)
    expect(reads).toMatchInlineSnapshot(`0`)
  })

  test('prompt none: opens with prompt=none and no access key, returns no session at login_required, and opens nothing after a sign-out', async () => {
    const urls: URL[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            const parsed = new URL(url)
            urls.push(parsed)
            const state = parsed.searchParams.get('state')
            return Promise.resolve(
              `com.example.app:/callback?error=login_required&state=${state}`,
            )
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    const refused = await accounts.redirect.signIn({ prompt: 'none' })
    await accounts.signOut().catch(() => undefined)
    const afterSignOut = await accounts.redirect.signIn({ prompt: 'none' })
    const invalid = await accounts.redirect
      .signIn({ accessKey: { expiry: 3600 }, prompt: 'none' })
      .catch((error: unknown) => String(error))

    expect({
      afterSignOut,
      invalid,
      opened: urls.map((url) => [
        url.searchParams.get('prompt'),
        url.searchParams.has('key_authorization'),
      ]),
      refused,
    }).toMatchInlineSnapshot(`
      {
        "afterSignOut": undefined,
        "invalid": "TypeError: Invalid \`prompt: "none"\`: a silent sign-in shows no Tempo ID page, so it takes no \`accessKey\`, \`challenge\`, or \`funding\`. Remove them, or remove \`prompt\`.",
        "opened": [
          [
            "none",
            false,
          ],
        ],
        "refused": undefined,
      }
    `)
  })

  test('opens the browser with prompt=login while a sign-out at the call still runs', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","example-mobile",42431]'
    const memory = Store.memory()
    // The sign-out's write of the stored session waits until the sign-in opens, as a slow
    // revocation or logout does.
    const write = Promise.withResolvers<void>()
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => memory.removeItem(key),
      async setItem(key, value) {
        if (key === name) await write.promise
        return memory.setItem(key, value)
      },
    })
    await memory.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            write.resolve()
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    const signedOut = accounts.signOut().catch(() => undefined)
    await accounts.redirect.signIn({ accessKey: false })
    await signedOut

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
      ]
    `)
  })

  test("sends no prompt=login from an instance whose sign-out another instance's sign-in already answered", async () => {
    const values = new Map<string, string>()
    // Two `expo` presets of one app share the device's secure store.
    const secureStore = {
      deleteItemAsync: (key: string) =>
        Promise.resolve(void values.delete(key)),
      getItemAsync: (key: string) => Promise.resolve(values.get(key) ?? null),
      setItemAsync: (key: string, value: string) =>
        Promise.resolve(void values.set(key, value)),
    }
    const claims = {
      aud: 'example-mobile',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'http://127.0.0.1:9',
      sub: 'user_1',
    }
    const idToken = `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`
    const prompts: (string | null)[] = []
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        fetch: (input, init) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname !== '/oauth2/token')
            return Promise.resolve(new Response(null, { status: 404 }))
          return Promise.resolve(
            Response.json({
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: crypto.randomUUID(),
              token_type: 'Bearer',
            }),
          )
        },
        plugins: [
          redirect({
            // The user signs in on Tempo ID's page, which returns a code.
            open(url, options) {
              const params = new URL(url).searchParams
              prompts.push(params.get('prompt'))
              return Promise.resolve(
                `${options.redirectUri}?code=code&state=${params.get('state')}`,
              )
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store: DeviceStore.create(secureStore),
        url: 'http://127.0.0.1:9',
      })
    const accounts = create()
    const other = create()
    await Promise.all([accounts.session.get(), other.session.get()])

    // The first sign-in after the sign-out asks for a new login. The user then holds a new
    // Tempo ID session in the browser, so a later sign-in of either instance reuses it.
    await other.signOut()
    await accounts.redirect.signIn({ accessKey: false })
    await other.redirect.signIn({ accessKey: false })

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
        null,
      ]
    `)
  })

  test('writes no login hint at the refresh of a session that a relaunch restores, whose email the secure store holds', async () => {
    const values = new Map<string, string>()
    // The entries that the secure store reads or writes, and the entries that it writes.
    const touched: string[] = []
    const writes: string[] = []
    // The entry before the tuple of the deployment and the app, and any suffix, such as `:rotated`.
    const entry = (key: string) =>
      key
        .replace(/_([0-9a-f]{4})/g, (_, code: string) =>
          String.fromCharCode(Number.parseInt(code, 16)),
        )
        .replace(/\[.*\]/, '…')
    // The device's secure store, which keeps its values across launches of the app.
    const secureStore = {
      deleteItemAsync: (key: string) =>
        Promise.resolve(void values.delete(key)),
      getItemAsync(key: string) {
        touched.push(entry(key))
        return Promise.resolve(values.get(key) ?? null)
      },
      setItemAsync(key: string, value: string) {
        touched.push(entry(key))
        writes.push(entry(key))
        values.set(key, value)
        return Promise.resolve()
      },
    }
    const claims = {
      aud: 'example-mobile',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'http://127.0.0.1:9',
      sub: 'user_1',
    }
    const idToken = `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`
    // Each call is a launch of the app, with a new instance on the same secure store.
    const launch = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        fetch: (input, init) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname !== '/oauth2/token')
            return Promise.resolve(new Response(null, { status: 404 }))
          return Promise.resolve(
            Response.json({
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: crypto.randomUUID(),
              token_type: 'Bearer',
            }),
          )
        },
        plugins: [
          redirect({
            // The user signs in on Tempo ID's page, which returns a code.
            open(url, options) {
              const params = new URL(url).searchParams
              return Promise.resolve(
                `${options.redirectUri}?code=code&state=${params.get('state')}`,
              )
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store: DeviceStore.create(secureStore),
        url: 'http://127.0.0.1:9',
      })
    const first = launch()
    await first.session.get()
    await first.redirect.signIn({ accessKey: false })
    await expect.poll(() => writes.includes('tempo-id:login-hint:…')).toBe(true)
    const second = launch()
    await second.session.get()
    touched.length = 0
    writes.length = 0

    await second.session.refresh()
    // The refresh runs the plugin's `afterSignIn` hook, which accesses the email after the refresh
    // resolves. A later call on the entry waits for the hook's write of it.
    await expect
      .poll(() => touched.includes('tempo-id:login-hint:…'))
      .toBe(true)
    await DeviceStore.create(secureStore).update!(
      'tempo-id:login-hint:["http://127.0.0.1:9","example-mobile"]',
      (value) => ({ result: undefined, value }),
    )

    expect(writes).toMatchInlineSnapshot(`
      [
        "tempo-id:session:…:rotated",
        "tempo-id:session:…:rotated",
        "tempo-id:session:…",
      ]
    `)
  })

  test('replaces a login hint that the secure store holds as no JSON at the refresh of a session that a relaunch restores', async () => {
    const values = new Map<string, string>()
    // The device's secure store, which keeps its values across launches of the app.
    const secureStore = {
      deleteItemAsync: (key: string) =>
        Promise.resolve(void values.delete(key)),
      getItemAsync: (key: string) => Promise.resolve(values.get(key) ?? null),
      setItemAsync(key: string, value: string) {
        values.set(key, value)
        return Promise.resolve()
      },
    }
    const claims = {
      aud: 'example-mobile',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'http://127.0.0.1:9',
      sub: 'user_1',
    }
    const idToken = `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`
    const hintKey =
      'tempo-id:login-hint:["http://127.0.0.1:9","example-mobile"]'
    const reader = DeviceStore.create(secureStore)
    // Each call is a launch of the app, with a new instance on the same secure store.
    const launch = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        fetch: (input, init) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname !== '/oauth2/token')
            return Promise.resolve(new Response(null, { status: 404 }))
          return Promise.resolve(
            Response.json({
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: crypto.randomUUID(),
              token_type: 'Bearer',
            }),
          )
        },
        plugins: [
          redirect({
            // The user signs in on Tempo ID's page, which returns a code.
            open(url, options) {
              const params = new URL(url).searchParams
              return Promise.resolve(
                `${options.redirectUri}?code=code&state=${params.get('state')}`,
              )
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store: DeviceStore.create(secureStore),
        url: 'http://127.0.0.1:9',
      })
    const first = launch()
    await first.session.get()
    await first.redirect.signIn({ accessKey: false })
    await expect.poll(() => reader.getItem(hintKey)).toBe('user@example.com')
    // The entry of the login hint holds text that is no JSON, such as after a failed write.
    const [key] = [...values.keys()].filter((key) => key.includes('login-hint'))
    values.set(key!, '{')
    const second = launch()
    await second.session.get()

    await second.session.refresh()

    await expect
      .poll(() => reader.getItem(hintKey).catch((error: Error) => error.name))
      .toBe('user@example.com')
  })

  test('writes no login hint after a sign-out that starts while the update of a hint that the secure store holds as no JSON reads it', async () => {
    const values = new Map<string, string>()
    // The calls on the entry of the login hint, and a read of it that waits until the test releases it.
    const calls: string[] = []
    let held: PromiseWithResolvers<void> | undefined
    // The device's secure store, which keeps its values across launches of the app.
    const secureStore = {
      deleteItemAsync(key: string) {
        if (key.includes('login-hint')) calls.push('delete')
        return Promise.resolve(void values.delete(key))
      },
      async getItemAsync(key: string) {
        if (key.includes('login-hint')) {
          calls.push('get')
          await held?.promise
        }
        return values.get(key) ?? null
      },
      setItemAsync(key: string, value: string) {
        if (key.includes('login-hint')) calls.push('set')
        values.set(key, value)
        return Promise.resolve()
      },
    }
    const claims = {
      aud: 'example-mobile',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'http://127.0.0.1:9',
      sub: 'user_1',
    }
    const idToken = `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`
    // Each call is a launch of the app, with a new instance on the same secure store.
    const launch = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        fetch: (input, init) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname !== '/oauth2/token')
            return Promise.resolve(new Response(null, { status: 404 }))
          return Promise.resolve(
            Response.json({
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: crypto.randomUUID(),
              token_type: 'Bearer',
            }),
          )
        },
        plugins: [
          redirect({
            // The user signs in on Tempo ID's page, which returns a code.
            open(url, options) {
              const params = new URL(url).searchParams
              return Promise.resolve(
                `${options.redirectUri}?code=code&state=${params.get('state')}`,
              )
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store: DeviceStore.create(secureStore),
        url: 'http://127.0.0.1:9',
      })
    const first = launch()
    await first.session.get()
    await first.redirect.signIn({ accessKey: false })
    await expect.poll(() => calls.includes('set')).toBe(true)
    // The entry of the login hint holds text that is no JSON, such as after a failed write.
    const [key] = [...values.keys()].filter((key) => key.includes('login-hint'))
    values.set(key!, '{')
    const second = launch()
    await second.session.get()
    held = Promise.withResolvers()
    calls.length = 0

    await second.session.refresh()
    await expect.poll(() => calls).toEqual(['get'])
    const signedOut = second.signOut().catch(() => undefined)
    held.resolve()
    await signedOut

    // The removals of the sign-out, of the hook, and of the first instance, which the sign-out reaches.
    await expect
      .poll(() => calls)
      .toEqual(['get', 'delete', 'delete', 'delete'])
    expect(values.has(key!)).toBe(false)
  })

  test("sends no prompt=login from an instance whose sign-out another instance's sign-in on the same `Store.memory` already answered", async () => {
    const claims = {
      aud: 'https://app.example.com',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'http://127.0.0.1:9',
      sub: 'user_1',
    }
    const idToken = `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`
    const prompts: (string | null)[] = []
    // Two instances of one page share the store, such as two of its components.
    const store = Store.memory()
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'https://app.example.com',
        fetch: (input, init) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname !== '/oauth2/token')
            return Promise.resolve(new Response(null, { status: 404 }))
          return Promise.resolve(
            Response.json({
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: crypto.randomUUID(),
              token_type: 'Bearer',
            }),
          )
        },
        plugins: [
          redirect({
            // The user signs in on Tempo ID's page, which returns a code.
            open(url, options) {
              const params = new URL(url).searchParams
              prompts.push(params.get('prompt'))
              return Promise.resolve(
                `${options.redirectUri}?code=code&state=${params.get('state')}`,
              )
            },
          }),
        ],
        redirectUri: 'https://app.example.com/callback',
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create()
    const other = create()
    await Promise.all([accounts.session.get(), other.session.get()])

    // The first sign-in after the sign-out asks for a new login. The user then holds a new
    // Tempo ID session in the browser, so a later sign-in of either instance reuses it.
    await other.signOut()
    await accounts.redirect.signIn({ accessKey: false })
    await other.redirect.signIn({ accessKey: false })

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
        null,
      ]
    `)
  })

  test('opens no silent sign-in, and requests prompt=login, after a sign-out of an instance without the plugin on the same store', async () => {
    // Two instances of one page share the store, which holds the user's session. Only one holds
    // the plugin.
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const prompts: (string | null)[] = []
    const options = {
      chain: 42431,
      clientId: 'https://app.example.com',
      redirectUri: 'https://app.example.com/callback',
      store,
      url: 'http://127.0.0.1:9',
    } as const
    const accounts = Accounts.create({
      ...options,
      plugins: [
        redirect({
          // The user closes the system browser, so no code reaches the app.
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
    })
    const other = Accounts.create({ ...options, plugins: [] })
    await Promise.all([accounts.session.get(), other.session.get()])

    // No Tempo ID listens at the URL, so the revocation fails, and the sign-out still ends the session.
    await other.signOut().catch(() => undefined)
    const silent = await accounts.redirect.signIn({ prompt: 'none' })
    await accounts.redirect.signIn({ accessKey: false })

    expect({ prompts, silent }).toMatchInlineSnapshot(`
      {
        "prompts": [
          "login",
        ],
        "silent": undefined,
      }
    `)
  })

  test('sends no stored email as login_hint after a sign-out of an instance without the plugin, which an instance created after it reads', async () => {
    // The store holds the user's session and the email that an earlier sign-in of the plugin wrote.
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    await store.setItem(
      'tempo-id:login-hint:["http://127.0.0.1:9","https://app.example.com"]',
      'user@example.com',
    )
    const requests: { loginHint: string | null; prompt: string | null }[] = []
    const options = {
      chain: 42431,
      clientId: 'https://app.example.com',
      redirectUri: 'https://app.example.com/callback',
      store,
      url: 'http://127.0.0.1:9',
    } as const
    const other = Accounts.create({ ...options, plugins: [] })
    await other.session.get()

    // No Tempo ID listens at the URL, so the revocation fails, and the sign-out still ends the
    // session. The instance with the plugin starts after it, such as after a restart of the app.
    await other.signOut().catch(() => undefined)
    const accounts = Accounts.create({
      ...options,
      plugins: [
        redirect({
          // The user closes the system browser, so no code reaches the app.
          open(url) {
            const params = new URL(url).searchParams
            requests.push({
              loginHint: params.get('login_hint'),
              prompt: params.get('prompt'),
            })
            return Promise.resolve(undefined)
          },
        }),
      ],
    })
    await accounts.redirect.signIn({ accessKey: false })

    expect(requests).toMatchInlineSnapshot(`
      [
        {
          "loginHint": null,
          "prompt": "login",
        },
      ]
    `)
  })

  test('opens no silent sign-in, and requests prompt=login, after a sign-out with everywhere that Tempo ID answered, of an instance without the plugin', async () => {
    // The store holds the user's session. The logout sends the app's cookies, not the system
    // browser's, so the browser keeps its Tempo ID session.
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","example-mobile",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const prompts: (string | null)[] = []
    const requests: string[] = []
    const options = {
      chain: 42431,
      clientId: 'example-mobile',
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    } as const
    const other = Accounts.create({
      ...options,
      // Tempo ID answers the revocation and the logout.
      fetch: (input, init) => {
        const { pathname } = new URL(new Request(input, init).url)
        requests.push(pathname)
        return Promise.resolve(Response.json({}))
      },
      plugins: [],
    })
    await other.session.get()

    // The instance with the plugin starts after the sign-out, such as after a restart of the app.
    const signedOut = await other.signOut({ everywhere: true }).then(
      () => 'resolved',
      (error: unknown) => (error as Error).name,
    )
    const accounts = Accounts.create({
      ...options,
      plugins: [
        redirect({
          // The user closes the system browser, so no code reaches the app.
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
    })
    const silent = await accounts.redirect.signIn({ prompt: 'none' })
    await accounts.redirect.signIn({ accessKey: false })

    expect({ prompts, requests, signedOut, silent }).toMatchInlineSnapshot(`
      {
        "prompts": [
          "login",
        ],
        "requests": [
          "/oauth2/revoke",
          "/v1/auth/logout",
        ],
        "signedOut": "resolved",
        "silent": undefined,
      }
    `)
  })

  test('keeps the signed-out mark of a sign-out with everywhere, of an instance without the plugin, after a guest selection', async () => {
    // The logout sends the app's cookies, not the system browser's, so the browser keeps its Tempo
    // ID session. A guest selection signs in to no Tempo ID session.
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","example-mobile",42431]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const prompts: (string | null)[] = []
    const options = {
      chain: 42431,
      clientId: 'example-mobile',
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    } as const
    const other = Accounts.create({
      ...options,
      // Tempo ID answers the revocation and the logout.
      fetch: () => Promise.resolve(Response.json({})),
      plugins: [],
    })
    await other.session.get()
    await other.signOut({ everywhere: true })
    const accounts = Accounts.create({
      ...options,
      guest: true,
      plugins: [
        redirect({
          // The first sign-in selects "Continue as guest". The user closes the system browser at
          // each later one, so no code reaches the app.
          open(url, options) {
            const params = new URL(url).searchParams
            prompts.push(params.get('prompt'))
            if (prompts.length > 1) return Promise.resolve(undefined)
            return Promise.resolve(
              `${options.redirectUri}?guest=1&state=${params.get('state')}`,
            )
          },
        }),
      ],
    })

    const guest = await accounts.redirect.signIn({ accessKey: false })
    const silent = await accounts.redirect.signIn({
      accessKey: false,
      prompt: 'none',
    })
    await accounts.redirect.signIn({ accessKey: false })

    expect({
      guest: !!guest && Session.guest(guest),
      prompts,
      silent,
    }).toMatchInlineSnapshot(`
      {
        "guest": true,
        "prompts": [
          "login",
          "login",
        ],
        "silent": undefined,
      }
    `)
  })

  test('requests prompt=login after a sign-out whose flag the store wrote, when the read of the flag fails', async () => {
    const memory = Store.memory()
    // The read of the sign-out flag fails, as a store that does not respond does.
    const store = Store.from({
      async getItem(key) {
        if (key.startsWith('tempo-id:signed-out:'))
          throw new Error('The store did not respond.')
        return memory.getItem(key)
      },
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    await accounts.signOut()
    await accounts.redirect.signIn({ accessKey: false })

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
      ]
    `)
  })

  test('requests prompt=login after its own sign-out on a store without update, whose removal of the flag can drop a newer flag', async () => {
    const memory = Store.memory()
    // Without `update`, a sign-in removes the flag in a read and a write, so the store can lose a
    // flag that another instance wrote between them.
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // The stored flag is lost, as after such a removal by another instance.
    await accounts.signOut()
    await memory.removeItem(
      'tempo-id:signed-out:["http://127.0.0.1:9","example-mobile"]',
    )
    await accounts.redirect.signIn({ accessKey: false })

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
      ]
    `)
  })

  test("keeps another instance's flag that its sign-out writes while a sign-in on a store without update answers an earlier one", async () => {
    const key = 'tempo-id:signed-out:["http://127.0.0.1:9","example-mobile"]'
    const memory = Store.memory()
    // The sign-out of the other instance runs at the next read of the flag once the sign-in opened
    // the browser, before any removal of it, as a peer's write between a read and a removal does.
    let peer: (() => Promise<void>) | undefined
    let interleaved: Promise<void> | undefined
    const store = Store.from({
      async getItem(item) {
        const value = await memory.getItem(item)
        if (item === key && peer) await (interleaved ??= peer())
        return value
      },
      removeItem: (item) => memory.removeItem(item),
      setItem: (item, value) => memory.setItem(item, value),
    })
    const claims = {
      aud: 'example-mobile',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'http://127.0.0.1:9',
      sub: 'user_1',
    }
    const idToken = `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`
    const prompts: (string | null)[] = []
    // Instances of one app share the store, such as those of two tabs.
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        fetch: (input, init) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname !== '/oauth2/token')
            return Promise.resolve(new Response(null, { status: 404 }))
          return Promise.resolve(
            Response.json({
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: crypto.randomUUID(),
              token_type: 'Bearer',
            }),
          )
        },
        plugins: [
          redirect({
            // The browser keeps the previous user's Tempo ID session, so Tempo ID returns a code
            // without its sign-in page unless the request asks for `prompt=login`.
            open(url, options) {
              const params = new URL(url).searchParams
              prompts.push(params.get('prompt'))
              if (prompts.length === 1) peer = () => other.signOut()
              return Promise.resolve(
                `${options.redirectUri}?code=code&state=${params.get('state')}`,
              )
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create()
    const other = create()
    await Promise.all([accounts.session.get(), other.session.get()])

    await accounts.signOut()
    await accounts.redirect.signIn({ accessKey: false })
    // Without a read of the flag after the sign-in, the sign-out runs after it.
    await (interleaved ??= other.signOut())
    peer = undefined
    const flag = await memory.getItem(key)
    // The next user opens the app in a new instance.
    const next = create()
    await next.session.get()
    await next.redirect.signIn({ accessKey: false })

    expect({ flag }).toMatchInlineSnapshot(
      { flag: expect.any(String) },
      `
      {
        "flag": Any<String>,
      }
    `,
    )
    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
        "login",
      ]
    `)
  })

  test('signs in silently after a sign-in answers the sign-out flag on a store without update, also in a new instance', async () => {
    const memory = Store.memory()
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
    })
    const claims = {
      aud: 'example-mobile',
      email: 'user@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: 'http://127.0.0.1:9',
      sub: 'user_1',
    }
    const idToken = `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`
    const prompts: (string | null)[] = []
    const create = () =>
      Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        fetch: (input, init) => {
          const { pathname } = new URL(new Request(input, init).url)
          if (pathname !== '/oauth2/token')
            return Promise.resolve(new Response(null, { status: 404 }))
          return Promise.resolve(
            Response.json({
              access_token: 'access-token',
              expires_in: 3600,
              id_token: idToken,
              refresh_token: crypto.randomUUID(),
              token_type: 'Bearer',
            }),
          )
        },
        plugins: [
          redirect({
            open(url, options) {
              const params = new URL(url).searchParams
              prompts.push(params.get('prompt'))
              return Promise.resolve(
                `${options.redirectUri}?code=code&state=${params.get('state')}`,
              )
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store,
        url: 'http://127.0.0.1:9',
      })
    const accounts = create()
    await accounts.session.get()

    await accounts.signOut()
    await accounts.redirect.signIn({ accessKey: false })
    // The app restarts, and its next sign-in is silent.
    const next = create()
    await next.session.get()
    await next.signOut()
    await next.redirect.signIn({ accessKey: false })
    const restarted = create()
    await restarted.session.get()
    await restarted.redirect.signIn({ prompt: 'none' })

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
        "login",
        "none",
      ]
    `)
  })

  test('requests prompt=login after its own sign-out on a store that other processes share, whose update can drop a newer flag', async () => {
    const memory = Store.memory()
    // A store that other processes share, such as `Store.redis` on a cluster, can run `update` as
    // a read and a write that another process's `setItem` does not wait for.
    const store = Store.from({
      getItem: (key) => memory.getItem(key),
      removeItem: (key) => memory.removeItem(key),
      setItem: (key, value) => memory.setItem(key, value),
      async update(key, fn) {
        const { result, value } = fn(await memory.getItem(key))
        if (value === undefined) await memory.removeItem(key)
        else await memory.setItem(key, value)
        return result
      },
    })
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            prompts.push(new URL(url).searchParams.get('prompt'))
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // The stored flag is lost, as after such an `update` of another process.
    await accounts.signOut()
    await memory.removeItem(
      'tempo-id:signed-out:["http://127.0.0.1:9","example-mobile"]',
    )
    await accounts.redirect.signIn({ accessKey: false })

    expect(prompts).toMatchInlineSnapshot(`
      [
        "login",
      ]
    `)
  })

  test('keeps prompt=login for the next sign-in after a guest selection that follows a sign-out', async () => {
    const name =
      'tempo-id:session:["http://127.0.0.1:9","example-mobile",42431]'
    const store = Store.memory()
    await store.setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      guest: true,
      plugins: [
        redirect({
          // The first sign-in selects "Continue as guest". The second one is dismissed.
          open(url, options) {
            const params = new URL(url).searchParams
            prompts.push(params.get('prompt'))
            if (prompts.length > 1) return Promise.resolve(undefined)
            return Promise.resolve(
              `${options.redirectUri}?guest=1&state=${params.get('state')}`,
            )
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })
    await accounts.session.get()

    // Nothing listens at Tempo ID's URL, so the revocation fails, but the sign-out ends the session.
    await accounts.signOut().catch(() => undefined)
    const guest = await accounts.redirect.signIn({ accessKey: false })
    await accounts.redirect.signIn({ accessKey: false })

    expect([guest && Session.guest(guest), prompts]).toMatchInlineSnapshot(`
      [
        true,
        [
          "login",
          "login",
        ],
      ]
    `)
  })

  test('signIn throws Store.InvalidFileError before open, for a file that holds no valid JSON', async () => {
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    const file = Path.join(directory, 'session.json')
    Fs.writeFileSync(file, '{"tempo-id:session', { mode: 0o600 })
    const opened: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            opened.push(url)
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.file(file),
      url: 'http://127.0.0.1:9',
    })

    try {
      const error = await accounts.redirect
        .signIn({ accessKey: false })
        .catch((error: unknown) => error)

      // The save of the session reads the same file, so a sign-in in the browser would fail after
      // the user signs in.
      expect({
        error: String(error).replace(directory, '<directory>'),
        opened: opened.length,
      }).toMatchInlineSnapshot(`
        {
          "error": "Store.InvalidFileError: Invalid file: <directory>/session.json holds no valid JSON. Remove the file, and sign in again.",
          "opened": 0,
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('signIn throws the error of the store before open, when the read of the store fails', async () => {
    // A path that names a folder fails each read and each save with `EISDIR`.
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    const opened: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            opened.push(url)
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store: Store.file(directory),
      url: 'http://127.0.0.1:9',
    })

    try {
      const error = await accounts.redirect
        .signIn({ accessKey: false })
        .catch((error: unknown) => error)

      expect({
        error: String(error).replace(directory, '<directory>'),
        opened: opened.length,
      }).toMatchInlineSnapshot(`
        {
          "error": "Error: EISDIR: illegal operation on a directory, read",
          "opened": 0,
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('signIn keeps the configured chain and opens, when the stored chain selection of a store that parses each entry alone holds no valid JSON', async () => {
    const database = new PGlite()
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('seed', true)
    await database.query(
      'insert into tempo_id_store (key, value) values ($1, $2)',
      [
        'tempo-id:session:["http://127.0.0.1:9","example-mobile",42431]:chain',
        '{"chain',
      ],
    )
    const opened: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            opened.push(url)
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.redirect.signIn({ accessKey: false })

    expect({ opened: opened.length, session }).toMatchInlineSnapshot(`
      {
        "opened": 1,
        "session": undefined,
      }
    `)
  })

  test('signIn opens on the configured chain, when the stored chain selection and the sign-out flag of a store that parses each entry alone hold no valid JSON', async () => {
    const database = new PGlite()
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('seed', true)
    for (const key of [
      'tempo-id:session:["http://127.0.0.1:9","example-mobile",42431]:chain',
      'tempo-id:signed-out:["http://127.0.0.1:9","example-mobile"]',
    ])
      await database.query(
        'insert into tempo_id_store (key, value) values ($1, $2)',
        [key, '{"chain'],
      )
    const opened: string[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        redirect({
          open(url) {
            opened.push(url)
            return Promise.resolve(undefined)
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url: 'http://127.0.0.1:9',
    })

    const session = await accounts.redirect.signIn({ accessKey: false })

    expect({ opened: opened.length, session }).toMatchInlineSnapshot(`
      {
        "opened": 1,
        "session": undefined,
      }
    `)
  })

  test('signIn that starts in the same handler as a signOut keeps its session after one without everywhere, and yields to one with everywhere and to a second signOut', async () => {
    const claims = {
      aud: 'example-mobile',
      email: 'next@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      sub: 'user_2',
    }
    const requests: string[] = []
    const revocations: string[] = []
    const server = Http.createServer((request, response) => {
      const { pathname } = new URL(request.url!, 'http://127.0.0.1')
      requests.push(pathname)
      response.setHeader('content-type', 'application/json')
      if (pathname === '/oauth2/revoke') {
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk: string) => {
          body += chunk
        })
        request.on('end', () => {
          const token = new URLSearchParams(body).get('token')
          revocations.push(token === 'refresh-token' ? 'previous' : 'other')
          response.end('{}')
        })
        return
      }
      if (pathname !== '/oauth2/token') return void response.end('{}')
      const address = server.address() as AddressInfo
      const idToken = `e30.${Base64.fromString(
        JSON.stringify({ ...claims, iss: `http://127.0.0.1:${address.port}` }),
        { pad: false, url: true },
      )}.e30`
      response.end(
        JSON.stringify({
          access_token: 'access-next',
          expires_in: 3600,
          id_token: idToken,
          refresh_token: 'refresh-next',
          token_type: 'Bearer',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      server.close()
    })
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const results: Record<string, unknown> = {}
    for (const [name, { options, twice }] of Object.entries({
      everywhere: { options: { everywhere: true }, twice: false },
      local: { options: {}, twice: false },
      twice: { options: {}, twice: true },
    })) {
      requests.length = 0
      revocations.length = 0
      const memory = Store.memory()
      const opened = Promise.withResolvers<void>()
      const read = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const key = `tempo-id:session:["${url}","example-mobile",42431]`
      let reading = false
      const store = Store.from({
        ...memory,
        async getItem(item) {
          if (reading && item === key) {
            read.resolve()
            await resume.promise
          }
          return memory.getItem(item)
        },
      })
      await store.setItem(key, {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        plugins: [
          Plugin.from({
            hooks: { beforeSignOut: () => opened.promise },
            id: 'preset',
          }),
          redirect({
            async open(sent) {
              await read.promise
              opened.resolve()
              const state = new URL(sent).searchParams.get('state')
              return `com.example.app:/callback?code=code&state=${state}`
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store,
        url,
      })
      await accounts.session.get()

      reading = true
      const signedOut = accounts.signOut(options)
      const signedIn = accounts.redirect.signIn({ accessKey: false }).then(
        (session) => session?.user?.email,
        (error: Error) => error.name,
      )
      const second = twice ? accounts.signOut() : undefined
      await opened.promise
      resume.resolve()
      const [result] = await Promise.all([signedIn, signedOut, second])

      results[name] = {
        flagged: !!(await store.getItem(
          `tempo-id:signed-out:["${url}","example-mobile"]`,
        )),
        redeemed: requests.includes('/oauth2/token'),
        result,
        revocations: [...revocations],
        session: (await accounts.session.get())?.user?.email,
      }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "everywhere": {
          "flagged": true,
          "redeemed": false,
          "result": "Accounts.SupersededError",
          "revocations": [
            "previous",
          ],
          "session": undefined,
        },
        "local": {
          "flagged": false,
          "redeemed": true,
          "result": "next@example.com",
          "revocations": [
            "previous",
          ],
          "session": "next@example.com",
        },
        "twice": {
          "flagged": true,
          "redeemed": false,
          "result": "Accounts.SupersededError",
          "revocations": [
            "previous",
          ],
          "session": undefined,
        },
      }
    `)
  })

  test.each(['before', 'after'] as const)(
    'signIn completes inside a beforeSignOut hook of a plugin %s redirect that waits for it',
    async (order) => {
      const url = await tokenServer()
      const store = await signedInStore(url)
      const result = Promise.withResolvers<string | undefined>()
      const switcher = Plugin.from({
        hooks: {
          async beforeSignOut(context) {
            await context.session.emptied()
            const session = await accounts.redirect.signIn({ accessKey: false })
            result.resolve(session?.user?.email)
          },
        },
        id: 'switcher',
      })
      const plugin = redirect({
        open: (sent) =>
          Promise.resolve(
            `com.example.app:/callback?code=code&state=${new URL(sent).searchParams.get('state')}`,
          ),
      })
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        plugins: order === 'before' ? [switcher, plugin] : [plugin, switcher],
        redirectUri: 'com.example.app:/callback',
        store,
        url,
      })
      await accounts.session.get()

      await accounts.signOut()

      expect(await result.promise).toMatchInlineSnapshot(`"next@example.com"`)
      expect(
        await store.getItem(`tempo-id:signed-out:["${url}","example-mobile"]`),
      ).toMatchInlineSnapshot(`undefined`)
    },
  )

  test('signIn after a signOut joins no signIn from before it while the hook of an earlier plugin is pending', async () => {
    const url = await tokenServer()
    const store = await signedInStore(url)
    const hook = Promise.withResolvers<void>()
    const both = Promise.withResolvers<void>()
    const prompts: (string | null)[] = []
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [
        Plugin.from({
          hooks: { beforeSignOut: () => hook.promise },
          id: 'pending',
        }),
        redirect({
          async open(sent) {
            const { searchParams } = new URL(sent)
            prompts.push(searchParams.get('prompt'))
            if (prompts.length === 2) both.resolve()
            await both.promise
            return `com.example.app:/callback?code=code&state=${searchParams.get('state')}`
          },
        }),
      ],
      redirectUri: 'com.example.app:/callback',
      store,
      url,
    })
    await accounts.session.get()
    const settle = (promise: ReturnType<typeof accounts.redirect.signIn>) =>
      promise.then(
        (session) => session?.user?.email,
        (error: Error) => error.name,
      )

    const first = settle(accounts.redirect.signIn({ accessKey: false }))
    const signedOut = accounts.signOut()
    const second = settle(accounts.redirect.signIn({ accessKey: false }))
    // A joined call opens no second browser, so its result ends the wait of the first one too.
    void second.then(() => both.resolve())
    await expect.poll(() => prompts.length).toBe(2)
    const results = await Promise.all([first, second])
    hook.resolve()
    await signedOut

    expect(results).toMatchInlineSnapshot(`
      [
        "Accounts.SupersededError",
        "next@example.com",
      ]
    `)
    expect((await accounts.session.get())?.user?.email).toMatchInlineSnapshot(
      `"next@example.com"`,
    )
  })

  test('overlapping signOuts keep the flag of the last one when the store delays the first write', async () => {
    const memory = Store.memory()
    const key = 'tempo-id:signed-out:["http://127.0.0.1:9","example-mobile"]'
    const flags: unknown[] = []
    const held = Promise.withResolvers<void>()
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'example-mobile',
      plugins: [redirect({ open: () => Promise.resolve(undefined) })],
      redirectUri: 'com.example.app:/callback',
      store: Store.from({
        ...memory,
        async setItem(item, value) {
          if (item === key && flags.push(value) === 1) await held.promise
          return memory.setItem(item, value)
        },
      }),
      url: 'http://127.0.0.1:9',
    })

    const signedOut = Promise.all([accounts.signOut(), accounts.signOut()])
    await expect.poll(() => flags.length).toBeGreaterThan(0)
    held.resolve()
    await signedOut

    expect(flags.length).toMatchInlineSnapshot(`2`)
    expect((await memory.getItem(key)) === flags[1]).toMatchInlineSnapshot(
      `true`,
    )
  })

  test('redeems no code of a sign-in that a sign-out overtook while open was pending, and logs out again after one with everywhere only for a code', async () => {
    // Port 9 refuses each connection, so the sign-out completes offline, and a redemption fails.
    const url = 'http://127.0.0.1:9'
    const results: Record<string, { result: string; requests: string[] }> = {}
    for (const [name, { options, query, silent }] of Object.entries({
      everywhere: {
        options: { everywhere: true },
        query: 'code=code',
        silent: false,
      },
      // A browser without a Tempo ID session refuses a silent sign-in, which leaves no session to log out of.
      everywhereRefused: {
        options: { everywhere: true },
        query: 'error=login_required',
        silent: true,
      },
      local: { options: {}, query: 'code=code', silent: false },
    })) {
      const requests: string[] = []
      const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
      const store = Store.file(Path.join(directory, 'session.json'))
      await store.setItem(
        `tempo-id:session:["${url}","example-mobile",42431]`,
        {
          state: {
            session: Session.from({
              accessToken: 'access-token',
              expiresAt: Date.now() + 60 * 60 * 1000,
              refreshToken: 'refresh-token',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        fetch: (input, init) => {
          requests.push(new URL(new Request(input, init).url).pathname)
          return fetch(input, init)
        },
        plugins: [
          redirect({
            // The user signs out in the app while the system browser shows the sign-in. The offline
            // sign-out ends the session, keeps the refresh token to revoke later, and throws.
            async open(sent) {
              await accounts.signOut(options).catch(() => undefined)
              const state = new URL(sent).searchParams.get('state')
              return `com.example.app:/callback?${query}&state=${state}`
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store,
        url,
      })
      await accounts.session.get()

      const result = await accounts.redirect
        .signIn(
          silent ? { accessKey: false, prompt: 'none' } : { accessKey: false },
        )
        .then(
          (session) => String(session),
          (error: unknown) => (error as Error).name,
        )
      results[name] = { requests, result }
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "everywhere": {
          "requests": [
            "/oauth2/revoke",
            "/v1/auth/logout",
            "/v1/auth/logout",
          ],
          "result": "Accounts.RequestError",
        },
        "everywhereRefused": {
          "requests": [
            "/oauth2/revoke",
            "/v1/auth/logout",
          ],
          "result": "undefined",
        },
        "local": {
          "requests": [
            "/oauth2/revoke",
          ],
          "result": "Accounts.SupersededError",
        },
      }
    `)
  })

  test('refuses a callback of open outside the redirect URI before it redeems its code', async () => {
    const refusals: Record<string, unknown> = {}
    for (const [name, callback] of Object.entries({
      // iOS returns any URL on the app's scheme, so a lookalike path reaches `open`.
      path: 'com.example.app:/callback-other',
      scheme: 'com.other.app:/callback',
      web: 'https://app.example/callback',
    })) {
      const accounts = Accounts.create({
        chain: 42431,
        clientId: 'example-mobile',
        plugins: [
          redirect({
            open(url) {
              const state = new URL(url).searchParams.get('state')
              return Promise.resolve(`${callback}?code=code&state=${state}`)
            },
          }),
        ],
        redirectUri: 'com.example.app:/callback',
        store: Store.memory(),
        // Nothing listens on the port, so a code exchange fails with `server_error`.
        url: 'http://127.0.0.1:9',
      })
      const error = await accounts.redirect
        .signIn({ accessKey: false })
        .catch((error: unknown) => error)
      refusals[name] =
        error instanceof Accounts.RequestError
          ? `${error.code} ${error.status} ${error.field}: ${error.message}`
          : error
    }

    expect(refusals).toMatchInlineSnapshot(`
      {
        "path": "invalid_request 400 url: Invalid callback URL: it returns outside the redirect URI \`com.example.app:/callback\`. Resolve the callback at the redirect URI that \`open\` receives.",
        "scheme": "invalid_request 400 url: Invalid callback URL: it returns outside the redirect URI \`com.example.app:/callback\`. Resolve the callback at the redirect URI that \`open\` receives.",
        "web": "invalid_request 400 url: Invalid callback URL: it returns outside the redirect URI \`com.example.app:/callback\`. Resolve the callback at the redirect URI that \`open\` receives.",
      }
    `)
  })

  test('a page redirect joins static permissions with the original nested values but resolves dynamic permissions per call', async () => {
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: `
          import * as Fs from 'node:fs'
          import * as Os from 'node:os'
          import * as Path from 'node:path'
          import * as Accounts from '../Accounts.ts'
          import * as Store from '../Store.ts'
          import { redirect } from './index.ts'

          const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-redirect-'))
          process.on('exit', () => Fs.rmSync(directory, { force: true, recursive: true }))
          const requests = []
          globalThis.document = { cookie: '' }
          globalThis.window = globalThis
          globalThis.location = {
            assign(target) {
              const params = new URL(target).searchParams
              const authorization = JSON.parse(Buffer.from(params.get('key_authorization'), 'base64url').toString())
              requests.push({
                amount: params.get('funding_hint'),
                limit: authorization.limits[0].limit,
                resource: params.getAll('resource'),
              })
            },
            href: 'https://app.example/',
          }
          const create = (accessKey) => Accounts.create({
            accessKey,
            chain: 42431,
            clientId: 'example-web',
            plugins: [redirect()],
            redirectUri: 'https://app.example/callback',
            store: Store.file(Path.join(directory, 'session.json')),
          })
          const options = () => ({
            accessKey: { limits: [{ limit: 16n, token: 'ousd' }] },
            funding: { amount: '10' },
            resource: ['https://api.example/'],
          })

          let calls = 0
          let limit = 48n
          const accounts = create(() => {
            calls++
            return { limits: [{ limit, token: 'ousd' }] }
          })
          const input = options()
          const first = accounts.redirect.signIn(input)
          input.accessKey.limits[0].limit = 32n
          input.funding.amount = '20'
          input.resource[0] = 'https://other.example/'
          await Promise.all([first, accounts.redirect.signIn(options())])

          const dynamic = accounts.redirect.signIn()
          const immediate = calls
          await Promise.all([dynamic, accounts.redirect.signIn()])
          limit = 64n
          await accounts.redirect.signIn()

          const fixed = create({ limits: [{ limit: 80n, token: 'ousd' }] })
          await Promise.all([fixed.redirect.signIn(), fixed.redirect.signIn()])
          console.log(JSON.stringify({ calls, immediate, requests }))
          process.exit(0)
        `,
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      {
        encoding: 'utf8',
        input: output.outputFiles[0]!.text,
      },
    )

    expect(result.stderr || JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "calls": 3,
        "immediate": 0,
        "requests": [
          {
            "amount": "10",
            "limit": "0x10",
            "resource": [
              "https://api.example/",
            ],
          },
          {
            "amount": null,
            "limit": "0x30",
            "resource": [],
          },
          {
            "amount": null,
            "limit": "0x40",
            "resource": [],
          },
          {
            "amount": null,
            "limit": "0x50",
            "resource": [],
          },
        ],
      }
    `)
  })

  test('a page redirect reads its values on the restored chain, keeps them while it builds, and joins no request of other values', async () => {
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: `
          import * as Accounts from '../Accounts.ts'
          import * as Store from '../Store.ts'
          import { redirect } from './index.ts'

          const values = new Map()
          const tab = new Map()
          const listeners = []
          let requests = []
          globalThis.document = { cookie: '' }
          globalThis.window = globalThis
          globalThis.sessionStorage = {
            getItem: (key) => tab.get(key) ?? null,
            removeItem: (key) => { tab.delete(key) },
            setItem: (key, value) => { tab.set(key, String(value)) },
          }
          globalThis.addEventListener = (type, listener, capture) => {
            if (type === 'pageshow') listeners.push({ capture, listener })
          }
          globalThis.removeEventListener = (type, listener) => {
            const index = listeners.findIndex((entry) => entry.listener === listener)
            if (index !== -1) listeners.splice(index, 1)
          }
          globalThis.location = {
            assign(target) {
              const params = new URL(target).searchParams
              const encoded = params.get('key_authorization')
              const authorization = encoded && JSON.parse(Buffer.from(encoded, 'base64url').toString())
              requests.push({
                chain: authorization && Number(authorization.chainId),
                hint: params.get('login_hint'),
                limit: authorization && Number(authorization.limits[0].limit),
                organization: params.get('organization'),
                prompt: params.get('prompt'),
                resource: params.getAll('resource'),
              })
            },
            href: 'https://app.example/',
          }
          // The store holds each read of an email until the program resumes it.
          const reads = []
          let hold = false
          const store = {
            async getItem(key) {
              const value = values.get(key)
              if (hold && key.startsWith('tempo-id:login-hint:'))
                await new Promise((resolve) => reads.push(resolve))
              return value
            },
            async removeItem(key) { values.delete(key) },
            async setItem(key, value) { values.set(key, value) },
          }
          const create = (options = {}, stored = []) => {
            values.clear()
            for (const [key, value] of stored) values.set(key, value)
            tab.clear()
            requests = []
            return Accounts.create({
              accessKey: { limits: [{ limit: 48n, token: 'ousd' }] },
              chain: 42431,
              clientId: 'example-web',
              plugins: [redirect()],
              redirectUri: 'https://app.example/callback',
              store: Store.from(store),
              url: 'http://127.0.0.1:9',
              ...options,
            })
          }
          const results = {}

          // The app's getter names a lower limit on the chain that the store selects.
          {
            await create().switchChain({ chainId: 4217 })
            const accounts = create({}, [...values])
            await accounts.redirect.signIn({
              accessKey: {
                get limits() {
                  return [{ limit: accounts.config.chainId === 4217 ? 10n : 100n, token: 'ousd' }]
                },
              },
            })
            results.getter = requests.map(({ chain, limit }) => ({ chain, limit }))
          }

          // The app switches the chain, and changes its resource, while the request builds.
          {
            const resource = ['https://a.example/']
            const settled = []
            const accounts = create({
              accessKey: () => {
                if (settled.length === 0)
                  queueMicrotask(() => {
                    resource[0] = 'https://b.example/'
                    settled.push(accounts.switchChain({ chainId: 4217 }))
                  })
                return { limits: [{ limit: 48n, token: 'ousd' }] }
              },
              resource,
            })
            await accounts.redirect.signIn()
            await Promise.all(settled)
            results.building = {
              requests: requests.map(({ chain, resource }) => ({ chain, resource })),
              selected: accounts.config.chainId,
            }
          }

          // A property that no enumeration lists still names the organization.
          {
            await create().redirect.signIn(
              Object.defineProperty({ accessKey: false }, 'organization', { value: 'org_1' }),
            )
            results.organization = requests.map(({ organization }) => organization)
          }

          // A getter reads its value by the object that the app passed.
          {
            const organizations = new WeakMap()
            const input = {
              accessKey: false,
              get organization() { return organizations.get(this) },
            }
            organizations.set(input, 'org_2')
            await create().redirect.signIn(input)
            results.receiver = requests.map(({ organization }) => organization)
          }

          // A getter of the email runs once, so calls with other emails join none.
          {
            const accounts = create()
            for (const name of ['a', 'b']) {
              let count = 0
              await accounts.redirect.signIn({
                accessKey: false,
                get loginHint() { return name + ++count + '@example.com' },
              })
            }
            results.emails = requests.map(({ hint }) => hint)
          }

          // A sign-in after a sign-out shares no read of the email from before it.
          {
            const accounts = create()
            values.set('tempo-id:login-hint:["http://127.0.0.1:9","example-web"]', 'previous@example.com')
            hold = true
            const first = accounts.redirect.signIn({ accessKey: false })
            while (reads.length < 1) await new Promise((resolve) => setImmediate(resolve))
            await accounts.signOut()
            const second = accounts.redirect.signIn({ accessKey: false })
            await new Promise((resolve) => setImmediate(resolve))
            hold = false
            for (const resume of reads.splice(0)) resume()
            await Promise.all([first, second])
            results.hints = requests.map(({ hint }) => hint)
          }

          // A silent sign-in that leaves last displaces the interactive one.
          {
            const accounts = create()
            await accounts.redirect.signIn({ accessKey: false })
            await accounts.redirect.signIn({ prompt: 'none' })
            await accounts.redirect.signIn({ accessKey: false })
            results.displaced = requests.map(({ prompt }) => prompt)
          }

          // Only a return from the back-forward cache starts another request.
          {
            const accounts = create()
            const show = (persisted) => {
              for (const { capture, listener } of [...listeners])
                if (capture) listener({ persisted })
            }
            const counts = []
            for (const persisted of [undefined, false, true]) {
              if (persisted !== undefined) show(persisted)
              await accounts.redirect.signIn({ accessKey: false })
              counts.push(requests.length)
            }
            results.returned = counts
          }

          console.log(JSON.stringify(results))
          process.exit(0)
        `,
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      {
        encoding: 'utf8',
        input: output.outputFiles[0]!.text,
      },
    )

    expect(result.stderr || JSON.parse(result.stdout)).toMatchInlineSnapshot(`
      {
        "building": {
          "requests": [
            {
              "chain": 42431,
              "resource": [
                "https://a.example/",
              ],
            },
          ],
          "selected": 4217,
        },
        "displaced": [
          null,
          "none",
          null,
        ],
        "emails": [
          "a1@example.com",
          "b1@example.com",
        ],
        "getter": [
          {
            "chain": 4217,
            "limit": 10,
          },
        ],
        "hints": [
          null,
          null,
        ],
        "organization": [
          "org_1",
        ],
        "receiver": [
          "org_2",
        ],
        "returned": [
          1,
          1,
          2,
        ],
      }
    `)
  })

  test('silent signIn shortens the throttle to a minute only when the pushed request fails, and keeps the hour mark when the store write fails after a pushed request succeeds', async () => {
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Fs from 'node:fs'",
          "import * as Http from 'node:http'",
          "import * as Path from 'node:path'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Store from '../Store.ts'",
          "import { redirect } from './index.ts'",
          'const storage = new Map()',
          'globalThis.document = {}',
          'globalThis.sessionStorage = {',
          '  getItem: (key) => storage.get(key) ?? null,',
          '  removeItem: (key) => { storage.delete(key) },',
          '  setItem: (key, value) => { storage.set(key, String(value)) },',
          '}',
          `const directory = ${JSON.stringify(directory)}`,
          'async function run(mode) {',
          '  storage.clear()',
          '  const file = Path.join(directory, `${mode}.json`)',
          '  let parRequests = 0',
          '  const server = Http.createServer((_request, response) => {',
          '    parRequests += 1',
          "    if (mode === 'par-fails') {",
          "      response.writeHead(400, { connection: 'close', 'content-type': 'application/json' })",
          "      response.end(JSON.stringify({ error: 'invalid_request' }))",
          '      return',
          '    }',
          '    Fs.mkdirSync(file)',
          "    response.writeHead(200, { connection: 'close', 'content-type': 'application/json' })",
          "    response.end(JSON.stringify({ expires_in: 60, request_uri: 'urn:ietf:params:oauth:request_uri:test' }))",
          '  })',
          "  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))",
          '  const { port } = server.address()',
          '  const url = `http://127.0.0.1:${port}`',
          '  const accounts = Accounts.create({',
          '    chain: 42431,',
          "    clientId: 'example-web',",
          '    plugins: [redirect({ par: true })],',
          "    redirectUri: 'https://app.example/callback',",
          '    store: Store.file(file),',
          '    url,',
          '  })',
          '  try {',
          "    const error = await accounts.redirect.signIn({ prompt: 'none' }).catch((error) => error)",
          '    const key = `tempo-id:silent:${JSON.stringify([url, "example-web"])}`',
          '    const remaining = Number(storage.get(key)) - Date.now()',
          '    const window =',
          '      remaining > 50 * 60 * 1000 && remaining <= 60 * 60 * 1000',
          "        ? 'hour'",
          '        : remaining > 0 && remaining <= 60 * 1000',
          "          ? 'minute'",
          "          : 'other'",
          "    const second = await accounts.redirect.signIn({ prompt: 'none' })",
          '    return {',
          '      error: error instanceof Accounts.RequestError ? `${error.code} ${error.status}` : String(error),',
          '      parRequests,',
          '      second,',
          '      window,',
          '    }',
          '  } finally {',
          '    server.closeAllConnections()',
          '    await new Promise((resolve) => server.close(resolve))',
          '  }',
          '}',
          "const results = { parFails: await run('par-fails'), storeFails: await run('store-fails') }",
          'console.log(JSON.stringify(results))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    try {
      const result = ChildProcess.spawnSync(
        process.execPath,
        ['--input-type=module'],
        { encoding: 'utf8', input: output.outputFiles[0]!.text },
      )

      expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`
        {
          "parFails": {
            "error": "invalid_request 400",
            "parRequests": 1,
            "window": "minute",
          },
          "storeFails": {
            "error": "Error: EISDIR: illegal operation on a directory, read",
            "parRequests": 1,
            "window": "hour",
          },
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  }, 20_000)

  test('session.get on the callback page of a redirect without open restores no session of a silent sign-in that a sign-out followed, and revokes its refresh token only outside a logout in another tab, also after the app completed the redirect first', async () => {
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    // The program runs in a process of its own, with the globals of a page that Node lacks. Each
    // page load is a new instance on the same file store, at the URL that the page loads.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Http from 'node:http'",
          "import * as Path from 'node:path'",
          "import { Base64 } from 'ox'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Actions from '../actions/index.ts'",
          "import * as Store from '../Store.ts'",
          "import { redirect } from './index.ts'",
          'const storage = new Map()',
          'let assigned',
          "globalThis.document = { cookie: '' }",
          'globalThis.window = globalThis',
          'globalThis.history = { replaceState() {} }',
          'globalThis.sessionStorage = {',
          '  getItem: (key) => storage.get(key) ?? null,',
          '  removeItem: (key) => { storage.delete(key) },',
          '  setItem: (key, value) => { storage.set(key, String(value)) },',
          '}',
          'function load(href) {',
          '  const url = new URL(href)',
          '  globalThis.location = {',
          '    assign: (target) => { assigned = String(target) },',
          '    href: url.href,',
          '    origin: url.origin,',
          '    pathname: url.pathname,',
          '    search: url.search,',
          '  }',
          '}',
          'const requests = []',
          'let revoked',
          'const server = Http.createServer((request, response) => {',
          '  requests.push(request.url)',
          "  if (request.url === '/oauth2/revoke') revoked?.()",
          "  response.writeHead(200, { connection: 'close', 'content-type': 'application/json' })",
          "  if (request.url !== '/oauth2/token') return response.end('{}')",
          "  const claims = Base64.fromString(JSON.stringify({ aud: 'example-web', email: 'user@example.com', exp: Math.floor(Date.now()/1000) + 600, iss: url, sub: 'user_1' }), { pad: false, url: true })",
          '  response.end(JSON.stringify({',
          "    access_token: 'access-token',",
          '    expires_in: 3600,',
          '    id_token: `header.${claims}.signature`,',
          "    refresh_token: 'refresh-token',",
          "    token_type: 'Bearer',",
          '  }))',
          '})',
          "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))",
          'const url = `http://127.0.0.1:${server.address().port}`',
          `const directory = ${JSON.stringify(directory)}`,
          'async function run(name, options) {',
          '  storage.clear()',
          '  requests.length = 0',
          '  const create = () => Accounts.create({',
          '    chain: 42431,',
          "    clientId: 'example-web',",
          '    plugins: [redirect()],',
          "    redirectUri: 'https://app.example/callback',",
          '    store: Store.file(Path.join(directory, `${name}.json`)),',
          '    url,',
          '  })',
          "  load('https://app.example/')",
          '  const accounts = create()',
          "  await accounts.redirect.signIn(options.silent ? { prompt: 'none' } : { accessKey: false })",
          '  if (options.signOut) await accounts.signOut()',
          "  const state = new URL(assigned).searchParams.get('state')",
          '  // The mark of a logout with everywhere in another tab, which still runs.',
          '  if (options.logout)',
          "    await Store.file(Path.join(directory, `${name}.json`)).setItem(`tempo-id:session:${JSON.stringify([url, 'example-web', 42431])}:signed-out:logout`, 'logout_1')",
          '  load(`https://app.example/callback?code=code&state=${state}`)',
          '  // The revocation runs beside session.get, so the program waits a bounded time for it.',
          '  const revocation = new Promise((resolve) => { revoked = resolve; setTimeout(resolve, 1_000) })',
          '  const callback = create()',
          '  // The app completes the redirect itself before the plugin, which then receives its result.',
          '  if (options.app) Actions.redirect.complete(callback.config).catch(() => undefined)',
          '  const session = await callback.session.get()',
          '  await revocation',
          '  return { requests: [...requests], session: session?.user?.email ?? null }',
          '}',
          'const results = {',
          "  interactiveAfterSignOut: await run('interactive', { signOut: true, silent: false }),",
          "  silent: await run('silent', { signOut: false, silent: true }),",
          "  silentAfterSignOut: await run('signed-out', { signOut: true, silent: true }),",
          "  silentAfterSignOutCompletedByApp: await run('app', { app: true, signOut: true, silent: true }),",
          "  silentCompletedByApp: await run('app-signed-in', { app: true, signOut: false, silent: true }),",
          "  silentDuringLogout: await run('logout', { logout: true, signOut: true, silent: true }),",
          '}',
          'server.closeAllConnections()',
          'server.close()',
          'console.log(JSON.stringify(results))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    try {
      const result = ChildProcess.spawnSync(
        process.execPath,
        ['--input-type=module'],
        { encoding: 'utf8', input: output.outputFiles[0]!.text },
      )

      expect(result.stderr || JSON.parse(result.stdout)).toMatchInlineSnapshot(`
        {
          "interactiveAfterSignOut": {
            "requests": [
              "/oauth2/token",
            ],
            "session": "user@example.com",
          },
          "silent": {
            "requests": [
              "/oauth2/token",
            ],
            "session": "user@example.com",
          },
          "silentAfterSignOut": {
            "requests": [
              "/oauth2/token",
              "/oauth2/revoke",
            ],
            "session": null,
          },
          "silentAfterSignOutCompletedByApp": {
            "requests": [
              "/oauth2/token",
              "/oauth2/revoke",
            ],
            "session": null,
          },
          "silentCompletedByApp": {
            "requests": [
              "/oauth2/token",
            ],
            "session": "user@example.com",
          },
          "silentDuringLogout": {
            "requests": [
              "/oauth2/token",
            ],
            "session": null,
          },
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  }, 20_000)

  test("session.get keeps another page's own code and state, such as another provider's callback, and drops an unsolicited code at the redirect URI of each instance, also with a trailing slash, or with Tempo ID's iss, and keeps the callback of another app's redirect", async () => {
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    // The program runs in a process of its own, with the globals of a page that Node lacks. Each
    // page load is a new instance on the same file store, at the URL that the page loads.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Http from 'node:http'",
          "import * as Path from 'node:path'",
          "import { Base64 } from 'ox'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Actions from '../actions/index.ts'",
          "import * as Store from '../Store.ts'",
          "import { redirect } from './index.ts'",
          'const storage = new Map()',
          'const replaced = []',
          'let assigned',
          "globalThis.document = { cookie: '' }",
          'globalThis.window = globalThis',
          '// A replacement changes the URL that a later instance of the page reads.',
          'globalThis.history = { replaceState: (_state, _title, path) => { replaced.push(path); load(new URL(path, location.href).href) }, state: null }',
          'globalThis.sessionStorage = {',
          '  getItem: (key) => storage.get(key) ?? null,',
          '  removeItem: (key) => { storage.delete(key) },',
          '  setItem: (key, value) => { storage.set(key, String(value)) },',
          '}',
          'function load(href) {',
          '  const url = new URL(href)',
          '  globalThis.location = {',
          '    assign: (target) => { assigned = String(target) },',
          '    href: url.href,',
          '    origin: url.origin,',
          '    pathname: url.pathname,',
          '    search: url.search,',
          '  }',
          '}',
          'const requests = []',
          'const server = Http.createServer((request, response) => {',
          '  requests.push(request.url)',
          "  response.writeHead(200, { connection: 'close', 'content-type': 'application/json' })",
          "  if (request.url !== '/oauth2/token') return response.end('{}')",
          "  const claims = Base64.fromString(JSON.stringify({ aud: 'example-web', email: 'user@example.com', exp: Math.floor(Date.now()/1000) + 600, iss: url, sub: 'user_1' }), { pad: false, url: true })",
          '  response.end(JSON.stringify({',
          "    access_token: 'access-token',",
          '    expires_in: 3600,',
          '    id_token: `header.${claims}.signature`,',
          "    refresh_token: 'refresh-token',",
          "    token_type: 'Bearer',",
          '  }))',
          '})',
          "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))",
          'const url = `http://127.0.0.1:${server.address().port}`',
          `const path = ${JSON.stringify(Path.join(directory, 'session.json'))}`,
          "const create = ({ clientId = 'example-web', issuer, redirectUri = 'https://app.example/callback' } = {}, store = Store.file(path)) => Accounts.create({",
          '  chain: 42431,',
          '  clientId,',
          '  ...(issuer ? { issuer } : {}),',
          '  plugins: [redirect()],',
          '  redirectUri,',
          '  store,',
          '  url,',
          '})',
          '// The user signs in once, and returns later to pages of the app.',
          "load('https://app.example/')",
          'await create().redirect.signIn({ accessKey: false })',
          "load(`https://app.example/callback?code=code&state=${new URL(assigned).searchParams.get('state')}`)",
          'await create().session.get()',
          '// The instances of a page load share one store, in the order of their options.',
          'async function visit(href, instances = [{}]) {',
          '  load(href)',
          '  replaced.length = 0',
          '  requests.length = 0',
          '  const store = Store.file(path)',
          '  let session',
          '  for (const options of instances)',
          '    session = await create(options, store).session.get()',
          '  return { replaced: [...replaced], requests: [...requests], session: session?.user?.email ?? null }',
          '}',
          '// Two instances of another app share the store of the instance whose redirect returns, and complete first.',
          'async function foreign() {',
          "  load('https://app.example/')",
          '  await create().redirect.signIn({ accessKey: false })',
          "  load(`https://app.example/callback?code=code&state=${new URL(assigned).searchParams.get('state')}`)",
          '  replaced.length = 0',
          '  requests.length = 0',
          '  const store = Store.file(path)',
          "  await create({ clientId: 'other-web', redirectUri: 'https://app.example/other' }, store).session.get()",
          "  await create({ clientId: 'other-web' }, store).session.get()",
          '  const session = await create({}, store).session.get()',
          '  return { replaced: [...replaced], requests: [...requests], session: session?.user?.email ?? null }',
          '}',
          '// The app navigates in the page while the first instance reads the store.',
          'async function navigated() {',
          "  load('https://app.example/shop?state=app')",
          '  replaced.length = 0',
          '  requests.length = 0',
          '  const store = Store.file(path)',
          '  const first = Actions.redirect.complete(create({}, store).config)',
          "  load('https://app.example/offer?code=PROMO&state=offer&iss=https%3A%2F%2Fid.example')",
          '  await first',
          "  await Actions.redirect.complete(create({ issuer: 'https://id.example' }, store).config)",
          '  return { href: location.href, replaced: [...replaced], requests: [...requests] }',
          '}',
          '// The app changes the fragment while the first instance reads the store.',
          'async function fragment() {',
          "  load('https://app.example/callback?code=crafted#intro')",
          '  replaced.length = 0',
          '  requests.length = 0',
          '  const store = Store.file(path)',
          "  const first = Actions.redirect.complete(create({ redirectUri: 'https://app.example/other' }, store).config)",
          "  load('https://app.example/callback?code=crafted#details')",
          '  await first',
          '  await Actions.redirect.complete(create({}, store).config)',
          '  return { href: location.href, replaced: [...replaced], requests: [...requests] }',
          '}',
          'const results = {',
          '  foreign: await foreign(),',
          '  fragment: await fragment(),',
          "  issuer: await visit(`https://app.example/popup?code=late&state=popup&iss=${encodeURIComponent(url)}`, [{ redirectUri: 'https://app.example/other' }]),",
          '  navigated: await navigated(),',
          "  otherIssuer: await visit('https://app.example/integrations/github/callback?code=gh_code&state=gh_state&iss=https%3A%2F%2Fgithub.com'),",
          "  otherPage: await visit('https://app.example/integrations/github/callback?code=gh_code&state=gh_state'),",
          "  publicIssuer: await visit('https://app.example/other?code=crafted&iss=https%3A%2F%2Fid.example', [{}, { issuer: 'https://id.example' }]),",
          "  redirectUri: await visit('https://app.example/callback?code=crafted&tab=1'),",
          "  registeredCode: await visit('https://app.example/callback?code=PROMO&code=crafted&tab=1', [{ redirectUri: 'https://app.example/callback?code=PROMO' }, {}]),",
          "  sharedStore: await visit('https://app.example/callback?code=crafted&state=unknown&tab=1', [{ redirectUri: 'https://app.example/other' }, {}]),",
          "  trailingSlash: await visit('https://app.example/callback/?code=crafted&tab=1'),",
          '}',
          'server.closeAllConnections()',
          'server.close()',
          'console.log(JSON.stringify(results))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    try {
      const result = ChildProcess.spawnSync(
        process.execPath,
        ['--input-type=module'],
        { encoding: 'utf8', input: output.outputFiles[0]!.text },
      )

      expect(result.stderr || JSON.parse(result.stdout)).toMatchInlineSnapshot(`
        {
          "foreign": {
            "replaced": [
              "/callback",
            ],
            "requests": [
              "/oauth2/token",
            ],
            "session": "user@example.com",
          },
          "fragment": {
            "href": "https://app.example/callback#details",
            "replaced": [
              "/callback#details",
            ],
            "requests": [],
          },
          "issuer": {
            "replaced": [
              "/popup",
            ],
            "requests": [],
            "session": "user@example.com",
          },
          "navigated": {
            "href": "https://app.example/offer?code=PROMO&state=offer&iss=https%3A%2F%2Fid.example",
            "replaced": [],
            "requests": [],
          },
          "otherIssuer": {
            "replaced": [],
            "requests": [],
            "session": "user@example.com",
          },
          "otherPage": {
            "replaced": [],
            "requests": [],
            "session": "user@example.com",
          },
          "publicIssuer": {
            "replaced": [
              "/other",
            ],
            "requests": [],
            "session": "user@example.com",
          },
          "redirectUri": {
            "replaced": [
              "/callback?tab=1",
            ],
            "requests": [],
            "session": "user@example.com",
          },
          "registeredCode": {
            "replaced": [
              "/callback?tab=1&code=PROMO",
            ],
            "requests": [],
            "session": "user@example.com",
          },
          "sharedStore": {
            "replaced": [
              "/callback?tab=1",
            ],
            "requests": [],
            "session": "user@example.com",
          },
          "trailingSlash": {
            "replaced": [
              "/callback/?tab=1",
            ],
            "requests": [],
            "session": "user@example.com",
          },
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  }, 20_000)

  test('session.get restores the session without the redirect actions on a page whose code or state is the app’s own', async () => {
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    // The program runs in a process of its own, with the globals of a page that Node lacks. Each
    // page load is a new instance on the same file store, at the URL that the page loads.
    await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      outdir: directory,
      outExtension: { '.js': '.mjs' },
      platform: 'node',
      splitting: true,
      stdin: {
        contents: [
          "import * as Accounts from '../Accounts.ts'",
          "import * as Store from '../Store.ts'",
          "import { redirect } from './index.ts'",
          "globalThis.document = { cookie: '' }",
          'globalThis.window = globalThis',
          'async function visit(href) {',
          '  const { origin, pathname, search } = new URL(href)',
          '  globalThis.location = { href, origin, pathname, search }',
          '  const accounts = Accounts.create({',
          '    chain: 42431,',
          "    clientId: 'example-web',",
          '    plugins: [redirect()],',
          "    redirectUri: 'https://app.example/callback',",
          '    store: Store.file(process.argv[2]),',
          "    url: 'http://127.0.0.1:9',",
          '  })',
          '  return await accounts.session.get().then((session) => session?.user?.email ?? null, (error) => [error.name, error.code, error.status, error.cause?.code])',
          '}',
          'console.log(JSON.stringify({',
          "  code: await visit('https://app.example/offer?code=SUMMER'),",
          "  otherProvider: await visit('https://app.example/integrations/github/callback?code=gh_code&state=gh_state'),",
          "  redirectUri: await visit('https://app.example/callback?code=crafted'),",
          "  returned: await visit('https://app.example/callback?code=code&state=6BLVzJ-tgtNba1pu54h-Jg'),",
          "  state: await visit('https://app.example/stores?state=CA'),",
          '}))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
    })

    try {
      // Without the file of the redirect actions, each page that loads them fails with `server_error`,
      // whose cause is the failed load.
      const actions = Fs.readdirSync(directory).filter((name) =>
        name.startsWith('redirect-'),
      )
      expect(actions.length).toMatchInlineSnapshot('1')
      for (const name of actions) Fs.rmSync(Path.join(directory, name))
      const path = Path.join(directory, 'session.json')
      await Store.file(path).setItem(
        'tempo-id:session:["http://127.0.0.1:9","example-web",42431]',
        {
          state: {
            session: Session.from({
              accessToken: 'access-token',
              expiresAt: Date.now() + 3_600_000,
              refreshToken: 'refresh-token',
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          },
          version: 0,
        },
      )

      const result = ChildProcess.spawnSync(
        process.execPath,
        [Path.join(directory, 'stdin.mjs'), path],
        { encoding: 'utf8' },
      )

      expect(result.stderr || JSON.parse(result.stdout)).toMatchInlineSnapshot(`
        {
          "code": "user@example.com",
          "otherProvider": "user@example.com",
          "redirectUri": [
            "Accounts.RequestError",
            "server_error",
            0,
            "ERR_MODULE_NOT_FOUND",
          ],
          "returned": [
            "Accounts.RequestError",
            "server_error",
            0,
            "ERR_MODULE_NOT_FOUND",
          ],
          "state": "user@example.com",
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  }, 20_000)

  test('session.get completes a redirect whose actions failed to load at the next call, unless a sign-in or a sign-out came first', async () => {
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    // Each page load runs in a process of its own, with the globals of a page that Node lacks. The
    // page of the callback starts without the file of the redirect actions, and puts it back later.
    await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      outdir: directory,
      outExtension: { '.js': '.mjs' },
      platform: 'node',
      splitting: true,
      stdin: {
        contents: [
          "import * as Fs from 'node:fs'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Plugin from '../Plugin.ts'",
          "import * as Session from '../Session.ts'",
          "import * as Store from '../Store.ts'",
          "import { redirect } from './index.ts'",
          'const [url, path, href, actions, scenario] = process.argv.slice(2)',
          'let assigned',
          "globalThis.document = { cookie: '' }",
          'globalThis.window = globalThis',
          'globalThis.history = { replaceState() {} }',
          'globalThis.sessionStorage = { getItem: () => null, removeItem() {}, setItem() {} }',
          'const { origin, pathname, search } = new URL(href)',
          'globalThis.location = { assign: (target) => { assigned = String(target) }, href, origin, pathname, search }',
          'const accounts = Accounts.create({',
          '  chain: 42431,',
          "  clientId: 'example-web',",
          '  plugins: [',
          '    redirect(),',
          '    Plugin.from({',
          '      actions: (context) => ({ adopt: (session) => context.session.change().commit(session) }),',
          "      id: 'other',",
          '    }),',
          '  ],',
          "  redirectUri: 'https://app.example/callback',",
          '  store: Store.file(path),',
          '  url,',
          '})',
          'const get = () => accounts.session.get().then((session) => session?.user.email ?? null, (error) => error.code)',
          'if (!scenario) {',
          '  await accounts.redirect.signIn({ accessKey: false })',
          '  console.log(assigned)',
          '  process.exit(0)',
          '}',
          'const first = await get()',
          "Fs.renameSync(actions + '.absent', actions)",
          "if (scenario === 'signIn')",
          "  await accounts.other.adopt(Session.from({ accessToken: 'other', expiresAt: Date.now() + 3_600_000, user: { email: 'other@example.com', id: 'user_2' } }))",
          "const signOut = scenario.startsWith('signOut') ? accounts.signOut({ everywhere: true }).then(() => 'resolved', () => 'rejected') : undefined",
          "if (scenario === 'signOutRejected') await signOut",
          'const next = await get()',
          'console.log(JSON.stringify({ first, next, signOut: await signOut }))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
    })
    const requests: string[] = []
    const server = Http.createServer((request, response) => {
      requests.push(request.url!)
      response.writeHead(request.url === '/v1/auth/logout' ? 500 : 200, {
        connection: 'close',
        'content-type': 'application/json',
      })
      if (request.url !== '/oauth2/token') return response.end('{}')
      const claims = Buffer.from(
        JSON.stringify({
          aud: 'example-web',
          email: 'user@example.com',
          exp: Math.floor(Date.now() / 1000) + 600,
          iss: url,
          sub: 'user_1',
        }),
      ).toString('base64url')
      return response.end(
        JSON.stringify({
          access_token: 'access-token',
          expires_in: 3600,
          id_token: `header.${claims}.signature`,
          refresh_token: 'refresh-token',
          token_type: 'Bearer',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const actions = Path.join(
      directory,
      Fs.readdirSync(directory).find((name) => name.startsWith('redirect-'))!,
    )
    const load = async (...args: string[]) => {
      const { stdout } = await promisify(ChildProcess.execFile)(
        process.execPath,
        [Path.join(directory, 'stdin.mjs'), url, ...args],
        { encoding: 'utf8' },
      )
      return stdout.trim()
    }

    try {
      const results: Record<string, unknown> = {}
      for (const scenario of [
        'retry',
        'retryOverSession',
        'signIn',
        'signOutRejected',
        'signOutRunning',
      ]) {
        const path = Path.join(directory, `${scenario}.json`)
        const assigned = await load(path, 'https://app.example/')
        const state = new URL(assigned).searchParams.get('state')
        if (scenario === 'retryOverSession')
          await Store.file(path).setItem(
            `tempo-id:session:${JSON.stringify([url, 'example-web', 42431])}`,
            {
              state: {
                session: Session.from({
                  accessToken: 'earlier',
                  expiresAt: Date.now() + 3_600_000,
                  user: { email: 'earlier@example.com', id: 'user_3' },
                }),
              },
              version: 0,
            },
          )
        requests.length = 0
        Fs.renameSync(actions, `${actions}.absent`)
        const result = await load(
          path,
          `https://app.example/callback?code=code&state=${state}`,
          actions,
          scenario,
        )
        results[scenario] = {
          ...JSON.parse(result),
          exchanges: requests.filter((path) => path === '/oauth2/token').length,
        }
      }

      expect(results).toMatchInlineSnapshot(`
        {
          "retry": {
            "exchanges": 1,
            "first": "server_error",
            "next": "user@example.com",
          },
          "retryOverSession": {
            "exchanges": 1,
            "first": "server_error",
            "next": "user@example.com",
          },
          "signIn": {
            "exchanges": 0,
            "first": "server_error",
            "next": "other@example.com",
          },
          "signOutRejected": {
            "exchanges": 0,
            "first": "server_error",
            "next": null,
            "signOut": "rejected",
          },
          "signOutRunning": {
            "exchanges": 0,
            "first": "server_error",
            "next": null,
            "signOut": "rejected",
          },
        }
      `)
    } finally {
      server.close()
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  }, 30_000)

  test('session.accessToken and session.fetch wait for the code exchange or the authorization of a session.get, and throw SignedOutError in a restore hook of another plugin, and after a refused code', async () => {
    const directory = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), 'accounts-redirect-'),
    )
    // The program runs in a process of its own, with the globals of a page that Node lacks. Each
    // page load is a new instance on the same file store, at the URL that the page loads.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Http from 'node:http'",
          "import * as Path from 'node:path'",
          "import { Base64 } from 'ox'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Plugin from '../Plugin.ts'",
          "import * as Store from '../Store.ts'",
          "import { redirect } from './index.ts'",
          'const storage = new Map()',
          'let assigned',
          "globalThis.document = { cookie: '' }",
          'globalThis.window = globalThis',
          'globalThis.history = { replaceState() {} }',
          'globalThis.sessionStorage = {',
          '  getItem: (key) => storage.get(key) ?? null,',
          '  removeItem: (key) => { storage.delete(key) },',
          '  setItem: (key, value) => { storage.set(key, String(value)) },',
          '}',
          'function load(href) {',
          '  const url = new URL(href)',
          '  globalThis.location = {',
          '    assign: (target) => { assigned = String(target) },',
          '    href: url.href,',
          '    origin: url.origin,',
          '    pathname: url.pathname,',
          '    search: url.search,',
          '  }',
          '}',
          'const requests = []',
          'let refused = false',
          '// Runs once the server receives the code, before it answers.',
          'let exchanging',
          'const server = Http.createServer(async (request, response) => {',
          "  requests.push([request.url, request.headers.authorization].filter(Boolean).join(' '))",
          "  const token = request.url === '/oauth2/token'",
          '  if (token) await exchanging?.()',
          "  response.writeHead(token && refused ? 400 : 200, { connection: 'close', 'content-type': 'application/json' })",
          "  if (request.url === '/v1/auth/session') return response.end(JSON.stringify({ user: { id: 'user_1' } }))",
          "  if (!token && request.url !== '/v1/authorize') return response.end('{}')",
          "  if (refused) return response.end(JSON.stringify({ error: 'invalid_grant' }))",
          "  const claims = Base64.fromString(JSON.stringify({ aud: 'example-web', email: 'user@example.com', exp: Math.floor(Date.now()/1000) + 600, iss: url, sub: 'user_1' }), { pad: false, url: true })",
          '  const tokens = {',
          "    access_token: 'access-token',",
          '    expires_in: 3600,',
          '    id_token: `header.${claims}.signature`,',
          "    refresh_token: 'refresh-token',",
          "    token_type: 'Bearer',",
          '  }',
          "  response.end(JSON.stringify(token ? tokens : { tokens, type: 'tokens' }))",
          '})',
          "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))",
          'const url = `http://127.0.0.1:${server.address().port}`',
          `const directory = ${JSON.stringify(directory)}`,
          'const settle = (promise) => promise.then((value) => value instanceof Response ? value.status : value, (error) => error.name)',
          '// Signs in through a redirect, and returns an instance of the callback page.',
          'async function callback(name, plugins = []) {',
          '  storage.clear()',
          '  requests.length = 0',
          '  const create = (plugins) => Accounts.create({',
          '    accessKey: false,',
          '    chain: 1337,',
          "    clientId: 'example-web',",
          '    plugins: [...plugins, redirect()],',
          "    redirectUri: 'https://app.example/callback',",
          '    store: Store.file(Path.join(directory, `${name}.json`)),',
          '    url,',
          '  })',
          "  load('https://app.example/')",
          '  await create([]).redirect.signIn({ accessKey: false })',
          "  load(`https://app.example/callback?code=code&state=${new URL(assigned).searchParams.get('state')}`)",
          '  return create(plugins)',
          '}',
          '// Reads the session, and calls the API at once, and again during the code exchange.',
          'async function run(name, options) {',
          '  const accounts = await callback(name)',
          '  let during',
          '  const received = new Promise((resolve) => {',
          '    exchanging = async () => {',
          '      exchanging = undefined',
          '      during = settle(accounts.session.fetch({ url: `${url}/during` }))',
          '      resolve()',
          '    }',
          '  })',
          '  const [session, accessToken, start] = await Promise.all([',
          '    settle(accounts.session.get(options).then((session) => session?.user?.email ?? null)),',
          '    settle(accounts.session.accessToken()),',
          '    settle(accounts.session.fetch({ url: `${url}/start` })),',
          '    received,',
          '  ])',
          '  return { accessToken, during: await during, requests: [...requests].sort(), session, start }',
          '}',
          '// The restore hook of another plugin reads the access token before the redirect completes.',
          'async function hook() {',
          '  let read',
          '  const restore = async () => { read = await settle(accounts.session.accessToken()) }',
          "  const accounts = await callback('hook', [Plugin.from({ hooks: { restore }, id: 'other' })])",
          '  const session = await accounts.session.get()',
          '  return { read, session: session?.user?.email ?? null }',
          '}',
          '// A visitor whose browser holds a Tempo ID session opens a page that is no callback.',
          'async function visit() {',
          "  const accounts = await callback('visit')",
          "  load('https://app.example/')",
          '  const [session, start] = await Promise.all([',
          '    accounts.session.get({ reauthorize: true }),',
          '    settle(accounts.session.fetch({ url: `${url}/start` })),',
          '  ])',
          '  return { requests: [...requests], session: session?.user?.email ?? null, start }',
          '}',
          'const results = {',
          '  hook: await hook(),',
          "  plain: await run('plain'),",
          "  reauthorize: await run('reauthorize', { reauthorize: true }),",
          '  visit: await visit(),',
          '}',
          'refused = true',
          "results.refused = await run('refused')",
          'server.closeAllConnections()',
          'server.close()',
          'console.log(JSON.stringify(results))',
          'process.exit(0)',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    try {
      const result = ChildProcess.spawnSync(
        process.execPath,
        ['--input-type=module'],
        {
          encoding: 'utf8',
          input: output.outputFiles[0]!.text,
          timeout: 15_000,
        },
      )

      expect(result.stderr || JSON.parse(result.stdout)).toMatchInlineSnapshot(`
        {
          "hook": {
            "read": "Accounts.SignedOutError",
            "session": "user@example.com",
          },
          "plain": {
            "accessToken": "access-token",
            "during": 200,
            "requests": [
              "/during Bearer access-token",
              "/oauth2/token",
              "/start Bearer access-token",
            ],
            "session": "user@example.com",
            "start": 200,
          },
          "reauthorize": {
            "accessToken": "access-token",
            "during": 200,
            "requests": [
              "/during Bearer access-token",
              "/oauth2/token",
              "/start Bearer access-token",
            ],
            "session": "user@example.com",
            "start": 200,
          },
          "refused": {
            "accessToken": "Accounts.SignedOutError",
            "during": "Accounts.SignedOutError",
            "requests": [
              "/oauth2/token",
            ],
            "session": "Accounts.RequestError",
            "start": "Accounts.SignedOutError",
          },
          "visit": {
            "requests": [
              "/v1/auth/session",
              "/v1/authorize",
              "/v1/account?chain=1337&client_id=example-web",
              "/start Bearer access-token",
            ],
            "session": "user@example.com",
            "start": 200,
          },
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  }, 20_000)

  test('loads the stored session on `session.status.subscribe` when `open` is provided, and leaves it pending without `open`', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const store = Store.file(path)
    const name =
      'tempo-id:session:["http://127.0.0.1:9","tempo-example-mobile",42431]'
    const now = Date.now()
    const ousd = '0x20c0000000000000000000006a37DA5C996874BE'
    try {
      await store.setItem(name, {
        state: {
          session: Session.from({
            accessKey: {
              account: '0x1111111111111111111111111111111111111111',
              chainId: 42431,
              keyAuthorization: {
                address: '0x2222222222222222222222222222222222222222',
                chainId: '0xa5bf',
                expiry: `0x${(Math.floor(now / 1000) + 86_400).toString(16)}`,
                keyId: '0x2222222222222222222222222222222222222222',
                keyType: 'secp256k1',
                limits: [{ limit: '0x5f5e100', token: ousd }],
                signature: {
                  r: '0x1',
                  s: '0x2',
                  type: 'secp256k1',
                  yParity: '0x0',
                },
              },
              lifetime: 86_400,
              privateKey:
                '0x0000000000000000000000000000000000000000000000000000000000000001',
            },
            accessToken: 'access-token',
            expiresAt: now + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      })
      const requests: string[] = []
      const withOpen = Accounts.create({
        accessKey: () => ({
          expiry: '1d',
          limits: [{ limit: '100', token: 'ousd' }],
        }),
        chain: 'testnet',
        clientId: 'tempo-example-mobile',
        fetch: (input, init) => {
          requests.push(String(input))
          return globalThis.fetch(input, init)
        },
        plugins: [redirect({ open: () => Promise.resolve(undefined) })],
        redirectUri: 'xyz.tempo.example.mobile:/callback',
        store,
        url: 'http://127.0.0.1:9',
      })
      const withOpenStatuses: string[] = []
      withOpen.session.status.subscribe((status, previous) =>
        withOpenStatuses.push(`${previous.status} > ${status.status}`),
      )
      await expect
        .poll(() => withOpen.session.status.get().status, { timeout: 1_000 })
        .toBe('signedIn')

      const withoutOpen = Accounts.create({
        chain: 'testnet',
        clientId: 'tempo-example-mobile',
        plugins: [redirect()],
        redirectUri: 'https://app.example/callback',
        store,
        url: 'http://127.0.0.1:9',
      })
      const withoutOpenStatuses: string[] = []
      withoutOpen.session.status.subscribe((status, previous) =>
        withoutOpenStatuses.push(`${previous.status} > ${status.status}`),
      )
      await expect(
        expect
          .poll(() => withoutOpen.session.status.get().status, {
            interval: 10,
            timeout: 150,
          })
          .not.toBe('pending'),
      ).rejects.toThrow()

      expect({
        requests,
        withOpen: {
          email: withOpen.session.status.get().session?.user.email,
          status: withOpen.session.status.get().status,
          statuses: withOpenStatuses,
        },
        withoutOpen: {
          status: withoutOpen.session.status.get().status,
          statuses: withoutOpenStatuses,
        },
      }).toMatchInlineSnapshot(`
        {
          "requests": [],
          "withOpen": {
            "email": "user@example.com",
            "status": "signedIn",
            "statuses": [
              "pending > signedIn",
            ],
          },
          "withoutOpen": {
            "status": "pending",
            "statuses": [],
          },
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })
})

/** A call of `open`: its options, and the redirect URI that its URL names. */
type Opened = {
  /** The second parameter of `open`. */
  options: unknown
  /** The `redirect_uri` of the URL, or `null` without one. */
  redirectUri: string | null
}

/** Starts a server that redeems each code for the tokens of `next@example.com`. */
async function tokenServer() {
  const server = Http.createServer((request, response) => {
    request.resume()
    response.setHeader('content-type', 'application/json')
    if (request.url !== '/oauth2/token') return void response.end('{}')
    const { port } = server.address() as AddressInfo
    const claims = {
      aud: 'example-mobile',
      email: 'next@example.com',
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: `http://127.0.0.1:${port}`,
      sub: 'user_2',
    }
    response.end(
      JSON.stringify({
        access_token: 'access-next',
        expires_in: 3600,
        id_token: `e30.${Base64.fromString(JSON.stringify(claims), { pad: false, url: true })}.e30`,
        refresh_token: 'refresh-next',
        token_type: 'Bearer',
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Returns a store that holds the session of `user@example.com` at the deployment of `url`. */
async function signedInStore(url: string) {
  const store = Store.memory()
  await store.setItem(`tempo-id:session:["${url}","example-mobile",42431]`, {
    state: {
      session: Session.from({
        accessToken: 'access-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: 'refresh-token',
        user: { email: 'user@example.com', id: 'user_1' },
      }),
    },
    version: 0,
  })
  return store
}

describe('machines.leave', () => {
  /** Starts the machine, and records the start and the stop of its watch of the page. */
  function start(options: { joinInterval?: number; request?: string } = {}) {
    const { joinInterval = 60_000, request = 'a' } = options
    const effects: string[] = []
    const actor = createActor(
      machines.leave.provide({
        actors: {
          page: fromCallback<machines.leave.Event>(() => {
            effects.push('page.start')
            return () => effects.push('page.stop')
          }),
        },
        delays: { joinInterval },
      }),
      { input: { request } },
    ).start()
    return { actor, effects }
  }

  test('settles, and stops the watch of the page, once the page stays or the sign-in fails', () => {
    const results = (['page.stay', 'signIn.fail'] as const).map((type) => {
      const { actor, effects } = start()
      actor.send({ type })
      return { effects, type, value: actor.getSnapshot().value }
    })

    expect(results).toMatchInlineSnapshot(`
      [
        {
          "effects": [
            "page.start",
            "page.stop",
          ],
          "type": "page.stay",
          "value": "settled",
        },
        {
          "effects": [
            "page.start",
            "page.stop",
          ],
          "type": "signIn.fail",
          "value": "settled",
        },
      ]
    `)
  })

  test('settles, and stops the watch of the page, after the interval', async () => {
    const { actor, effects } = start({ joinInterval: 0 })
    const before = actor.getSnapshot().value
    await waitFor(actor, (snapshot) => snapshot.status === 'done')

    expect(before).toMatchInlineSnapshot(`
      {
        "leaving": "pending",
      }
    `)
    expect(actor.getSnapshot().value).toMatchInlineSnapshot(`"settled"`)
    expect(effects).toMatchInlineSnapshot(`
      [
        "page.start",
        "page.stop",
      ]
    `)
  })

  test('reaches every state along its shortest paths, and joins only while the page leaves', () => {
    const events = {
      'page.displace': { type: 'page.displace' },
      'page.leave': { type: 'page.leave' },
      'page.stay': { type: 'page.stay' },
      'signIn.fail': { type: 'signIn.fail' },
    } satisfies Record<machines.leave.Event['type'], machines.leave.Event>
    const paths = getShortestPaths(machines.leave, {
      events: Object.values(events),
      input: { request: 'a' },
    })

    expect(
      paths.map(({ state }) => ({
        handled: Object.values(events).filter((event) => state.can(event))
          .length,
        joins: machines.joins(state, { request: 'a' }),
        value: state.value,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "handled": 3,
          "joins": true,
          "value": {
            "leaving": "pending",
          },
        },
        {
          "handled": 3,
          "joins": true,
          "value": {
            "leaving": "assigned",
          },
        },
        {
          "handled": 0,
          "joins": false,
          "value": "settled",
        },
      ]
    `)
  })

  test('never joins during a sign-out or after another navigation displaced the request', () => {
    const { actor } = start()
    const pending = machines.joins(actor.getSnapshot(), {
      request: 'a',
      signingOut: true,
    })
    actor.send({ type: 'page.displace' })
    const earlier = machines.joins(actor.getSnapshot(), { request: 'a' })
    actor.send({ type: 'page.leave' })
    actor.send({ type: 'page.displace' })

    expect(pending).toMatchInlineSnapshot(`false`)
    expect(earlier).toMatchInlineSnapshot(`true`)
    expect(
      machines.joins(actor.getSnapshot(), { request: 'a' }),
    ).toMatchInlineSnapshot(`false`)
  })

  test.for([
    { expected: true, held: 'a', name: 'the same request', request: 'a' },
    { expected: false, held: 'a', name: 'another request', request: 'b' },
    {
      expected: false,
      held: undefined,
      name: 'a request that no sign-in joins',
      request: undefined,
    },
  ])('joins: $name', (row) => {
    const actor = createActor(machines.leave, {
      input: { request: row.held },
    }).start()
    const joins = machines.joins(actor.getSnapshot(), { request: row.request })
    actor.stop()

    expect(joins).toBe(row.expected)
  })
})
