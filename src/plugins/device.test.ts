/**
 * Runs the `device` plugin without a server: what `device.signIn` and `device.authorize` throw for a
 * request without a response.
 * @module
 */
import { PGlite } from '@electric-sql/pglite'
import * as ChildProcess from 'node:child_process'
import * as Events from 'node:events'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import * as Net from 'node:net'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { P256, PublicKey } from 'ox'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { device } from './index.js'

describe('device', () => {
  test('authorize sends the stored chain after a CLI signs out and starts a new grant', async () => {
    const directory = await Fs.promises.mkdtemp(
      Path.join(Os.tmpdir(), 'device-'),
    )
    const file = Path.join(directory, 'session.json')
    const chains: (string | null)[] = []
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        chains.push(new URLSearchParams(body).get('chain_id'))
        response.writeHead(400).end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const cli = () =>
      Accounts.create({
        chain: 4217,
        clientId: 'cli:acme-example',
        plugins: [device()],
        store: Store.file(file),
        url: `http://127.0.0.1:${port}`,
      })

    try {
      const accounts = cli()
      await accounts.switchChain({ chainId: 42431 })
      await accounts.signOut()

      await cli()
        .device.authorize({ accessKey: undefined, challenge: 'hello' })
        .catch(() => undefined)

      expect(chains).toMatchInlineSnapshot(`
        [
          "42431",
        ]
      `)
    } finally {
      await Promise.all([
        new Promise((resolve) => server.close(resolve)),
        Fs.promises.rm(directory, { force: true, recursive: true }),
      ])
    }
  })

  // Nothing listens at the URL, so each request rejects with a network error.
  function create(store: Store.Store = Store.memory()) {
    return Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => {} })],
      store,
      url: 'http://127.0.0.1:9',
    })
  }

  test('authorize throws RequestError with status 0 when the code request receives no response', async () => {
    const accounts = create()

    const error = await accounts.device
      .authorize({
        accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The code request received no response. Check the connection, and request a new code.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
  })

  test('signIn names the access key with `device` in the code request, and with the hostname without it', async () => {
    // The server records the `device` parameter of each code request, and refuses the request.
    const devices: (string | null)[] = []
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        devices.push(new URLSearchParams(body).get('device'))
        response.statusCode = 400
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({ error: 'invalid_request', reason: 'rejected' }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => {} })],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    try {
      await accounts.device
        .signIn({ device: 'laptop' })
        .catch((error: unknown) => error)
      await accounts.device.signIn().catch((error: unknown) => error)

      expect(devices[0]).toMatchInlineSnapshot(`"laptop"`)
      expect(
        devices[1] === Os.hostname().trim().slice(0, 64),
      ).toMatchInlineSnapshot(`true`)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signIn names the access key `Unknown device` in a Cloudflare Worker, whose `node:os` returns `localhost` as each hostname', async () => {
    // The server records the `device` parameter of each code request, and refuses the request.
    const devices: (string | null)[] = []
    const server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        devices.push(new URLSearchParams(body).get('device'))
        response.statusCode = 400
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({ error: 'invalid_request', reason: 'rejected' }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(async () => {
      await new Promise((resolve) => server.close(resolve))
    })
    const { port } = server.address() as Net.AddressInfo
    const output = await Esbuild.build({
      bundle: true,
      conditions: ['workerd', 'worker', 'browser'],
      format: 'esm',
      logLevel: 'silent',
      mainFields: ['browser', 'module', 'main'],
      platform: 'neutral',
      stdin: {
        contents: [
          "import * as Accounts from '../Accounts.ts'",
          "import * as Store from '../Store.ts'",
          "import { device } from './device.ts'",
          'export default {',
          '  async fetch() {',
          '    const accounts = Accounts.create({',
          "      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },",
          '      chain: 42431,',
          "      clientId: 'cli:acme-example',",
          '      plugins: [device({ onCode: () => {} })],',
          '      store: Store.memory(),',
          `      url: 'http://127.0.0.1:${port}',`,
          '    })',
          "    await accounts.device.signIn({ device: 'Build server' }).catch(() => {})",
          '    await accounts.device.signIn().catch(() => {})',
          '    return new Response()',
          '  },',
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    // `no_global_navigator` removes `navigator`, so the check holds without it.
    for (const flags of [
      ['nodejs_compat'],
      ['nodejs_compat', 'no_global_navigator'],
    ]) {
      const miniflare = new Miniflare(
        convertV4MiniflareOptions({
          compatibilityDate: '2026-10-01',
          compatibilityFlags: flags,
          modules: true,
          script: output.outputFiles[0]!.text,
        }),
      )
      onTestFinished(() => miniflare.dispose())
      const response = await miniflare.dispatchFetch('http://localhost/')
      await response.body?.cancel()
    }

    expect(devices).toMatchInlineSnapshot(`
      [
        "Build server",
        "Unknown device",
        "Build server",
        "Unknown device",
      ]
    `)
  }, 20_000)

  test('request removes its listener of `signal` once it settles, so a shared signal keeps no listener of each call', async () => {
    const accounts = create()
    const controller = new AbortController()

    for (let call = 0; call < 3; call++)
      await accounts.device
        .request({ signal: controller.signal })
        .catch(() => undefined)

    expect(
      Events.getEventListeners(controller.signal, 'abort').length,
    ).toMatchInlineSnapshot(`0`)
  })

  test('signIn rejects with the reason of an aborted signal before the code request, and keeps the user signed out', async () => {
    const accounts = create()
    const controller = new AbortController()
    controller.abort(new Error('Timed out.'))

    const error = await accounts.device
      .signIn({ signal: controller.signal })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(`[Error: Timed out.]`)
    expect({
      session: await accounts.session.get(),
      status: accounts.session.status.get().status,
    }).toMatchInlineSnapshot(`
      {
        "session": undefined,
        "status": "signedOut",
      }
    `)
  })

  test('signIn rejects with the reason of an aborted signal, for a reason that is null', async () => {
    const accounts = create()
    const controller = new AbortController()
    controller.abort(null)

    const error = await accounts.device
      .signIn({ signal: controller.signal })
      .then(
        () => 'signedIn',
        (error: unknown) => error,
      )

    expect(error).toMatchInlineSnapshot(`null`)
  })

  test('signIn rejects with the reason of an aborted signal, and keeps the session, for a reason that is a refusal', async () => {
    const store = Store.memory()
    await store.setItem(
      'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",42431]',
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
    const accounts = create(store)
    await accounts.session.get()
    const controller = new AbortController()
    // An app can forward the error of another call through a shared controller.
    controller.abort(
      new Accounts.RequestError({
        code: 'access_denied',
        message: 'Refused.',
        signedIn: true,
        status: 400,
      }),
    )

    const error = await accounts.device
      .signIn({ signal: controller.signal })
      .catch((error: unknown) => error)

    expect({
      error: String(error),
      user: (await accounts.session.get())?.user?.id,
    }).toMatchInlineSnapshot(`
      {
        "error": "Accounts.RequestError: Refused.",
        "user": "user_1",
      }
    `)
  })

  test.each(['authorize', 'signIn'] as const)(
    '%s rejects with the reason of a signal that aborts while the read of the store stalls',
    async (method) => {
      // A read of a FIFO without a writer settles only once a writer opens it.
      const directory = Fs.mkdtempSync(
        Path.join(Os.tmpdir(), 'accounts-device-'),
      )
      const file = Path.join(directory, 'session.json')
      ChildProcess.execFileSync('mkfifo', [file])
      const codes: device.Code[] = []
      const accounts = Accounts.create({
        accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
        chain: 42431,
        clientId: 'cli:acme-example',
        plugins: [device({ onCode: (code) => void codes.push(code) })],
        store: Store.file(file),
        url: 'http://127.0.0.1:9',
      })
      const controller = new AbortController()

      try {
        const signal = controller.signal
        const pending = (
          method === 'authorize'
            ? accounts.device.authorize({
                accessKey: undefined,
                challenge: 'hello',
                signal,
              })
            : accounts.device.signIn({ signal })
        ).catch((error: unknown) => error)
        controller.abort(new Error('Timed out.'))
        const error = await pending

        expect({ codes: codes.length, error }).toMatchInlineSnapshot(`
        {
          "codes": 0,
          "error": [Error: Timed out.],
        }
      `)
      } finally {
        Fs.closeSync(Fs.openSync(file, 'w'))
        Fs.rmSync(directory, { force: true, recursive: true })
      }
    },
  )

  test('signIn aborts the code request at an abort of signal, so a stalled request holds no connection', async () => {
    // The server accepts each connection and never answers, as a stalled network does.
    const sockets: Net.Socket[] = []
    const server = Net.createServer((socket) => {
      sockets.push(socket)
      // The socket discards the request, so it reads the end of the connection.
      socket.resume()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => {} })],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })
    const controller = new AbortController()

    try {
      const signIn = accounts.device
        .signIn({ signal: controller.signal })
        .catch((error: unknown) => error)
      await expect.poll(() => sockets.length).toBe(1)
      controller.abort(new Error('Timed out.'))
      const error = await signIn

      expect(error).toMatchInlineSnapshot(`[Error: Timed out.]`)
      // Each connection of the code request ends, so none keeps the process alive.
      await expect
        .poll(() => sockets.every((socket) => socket.readableEnded))
        .toBe(true)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('authorize rejects with the reason of signal, for an abort while the body of the code response stalls', async () => {
    // The server sends the headers of a response, and never its body.
    const sockets: Net.Socket[] = []
    const server = Net.createServer((socket) => {
      sockets.push(socket)
      socket.once('data', () =>
        socket.write(
          'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{',
        ),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device()],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })
    const controller = new AbortController()

    try {
      const authorize = accounts.device
        .authorize({
          accessKey: {
            expiry: '7d',
            limits: [{ limit: '100', token: 'ousd' }],
          },
          signal: controller.signal,
        })
        .catch((error: unknown) => error)
      await expect.poll(() => sockets.length).toBe(1)
      await expect.poll(() => sockets[0]?.bytesWritten ?? 0).toBeGreaterThan(0)
      controller.abort(new Error('Timed out.'))
      const error = await authorize

      expect(error).toMatchInlineSnapshot(`[Error: Timed out.]`)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('signIn, authorize, and fundGuest throw RequestError with status 0 after 25 seconds, when the response or the body of the code request stalls', async () => {
    // One server accepts each connection and never answers. The other one stalls within the body.
    const instances = await Promise.all(
      (['response', 'body'] as const).map(async (stall) => {
        const server = Http.createServer((request, response) => {
          request.resume()
          if (stall === 'response') return
          response.setHeader('content-type', 'application/json')
          response.write('{')
        })
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        )
        onTestFinished(() => {
          server.closeAllConnections()
          server.close()
        })
        const { port } = server.address() as Net.AddressInfo
        return Accounts.create({
          accessKey: {
            expiry: '7d',
            limits: [{ limit: '100', token: 'ousd' }],
          },
          chain: 42431,
          clientId: 'cli:acme-example',
          plugins: [device({ onCode: () => {} })],
          store: Store.memory(),
          url: `http://127.0.0.1:${port}`,
        })
      }),
    )
    const settled: string[] = []
    /** Records the status of the refusal of `call`, once it settles. */
    const record = (name: string, call: Promise<unknown>) => {
      // `expect.poll` waits for `settled`, so a call that never settles fails the snapshot, not
      // the test's timeout.
      void call.catch((error: Accounts.RequestError) => {
        settled.push(`${name}: ${error.code} ${error.status}`)
      })
    }

    for (const { device } of instances) {
      record('signIn', device.signIn())
      record('authorize', device.authorize({ accessKey: undefined }))
      record(
        'fundGuest',
        device.fundGuest({
          chainId: 42431,
          funding: { amount: '5', token: 'ousd' },
          guest: 'guest',
        }),
      )
    }
    await expect
      .poll(() => settled.length, { interval: 100, timeout: 30_000 })
      .toBe(6)
      .catch(() => undefined)

    expect(settled.toSorted()).toMatchInlineSnapshot(`
      [
        "authorize: server_error 0",
        "authorize: server_error 0",
        "fundGuest: server_error 0",
        "fundGuest: server_error 0",
        "signIn: server_error 0",
        "signIn: server_error 0",
      ]
    `)
  }, 40_000)

  test('signIn throws RequestError with status 0, and keeps the user signed out in the file, when the code request receives no response', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-device-'))
    const file = Path.join(directory, 'session.json')
    const accounts = create(Store.file(file))

    try {
      const error = await accounts.device
        .signIn()
        .catch((error: unknown) => error)

      expect(error).toMatchInlineSnapshot(
        `[Accounts.RequestError: The code request received no response. Check the connection, and request a new code.]`,
      )
      expect({
        session: await accounts.session.get(),
        status: (error as Accounts.RequestError).status,
        statusAfter: accounts.session.status.get().status,
      }).toMatchInlineSnapshot(`
        {
          "session": undefined,
          "status": 0,
          "statusAfter": "signedOut",
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('signIn throws Store.InvalidFileError before the code request, for a file that holds no valid JSON', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-device-'))
    const file = Path.join(directory, 'session.json')
    Fs.writeFileSync(file, '{"tempo-id:session', { mode: 0o600 })
    const accounts = create(Store.file(file))

    try {
      const error = await accounts.device
        .signIn()
        .catch((error: unknown) => error)

      // Nothing listens at the URL, so a code request would reject with `Accounts.RequestError`.
      expect(
        String(error).replace(directory, '<directory>'),
      ).toMatchInlineSnapshot(
        `"Store.InvalidFileError: Invalid file: <directory>/session.json holds no valid JSON. Remove the file, and sign in again."`,
      )
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('signIn throws the error of the store before the code request, when the read of the store fails', async () => {
    // A path that names a folder fails each read and each save with `EISDIR`.
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-device-'))
    const codes: device.Code[] = []
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: (code) => void codes.push(code) })],
      store: Store.file(directory),
      url: 'http://127.0.0.1:9',
    })

    try {
      const error = await accounts.device
        .signIn()
        .catch((error: unknown) => error)

      // Nothing listens at the URL, so a code request would reject with `Accounts.RequestError`.
      expect({
        codes: codes.length,
        error: String(error).replace(directory, '<directory>'),
      }).toMatchInlineSnapshot(`
        {
          "codes": 0,
          "error": "Error: EISDIR: illegal operation on a directory, read",
        }
      `)
    } finally {
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  // A root user writes to the folder in spite of its mode.
  test.skipIf(process.getuid?.() === 0)(
    'signIn throws the error of the store before the code request, when the user cannot write to the folder of the `Store.file` file',
    async () => {
      const directory = Fs.mkdtempSync(
        Path.join(Os.tmpdir(), 'accounts-device-'),
      )
      const file = Path.join(directory, 'store.json')
      const requests: string[] = []
      // The server issues a code, and denies each poll, so a sign-in that requests a code ends.
      const server = Http.createServer((request, response) => {
        requests.push(request.url!)
        request.resume()
        response.setHeader('content-type', 'application/json')
        if (request.url === '/device/code')
          return void response.end(
            JSON.stringify({
              device_code: 'code',
              expires_in: 60,
              interval: 0.01,
              user_code: 'BCDF-GHJK',
              verification_uri: 'https://id.tempo.xyz/device',
              verification_uri_complete:
                'https://id.tempo.xyz/device?code=BCDF-GHJK',
            }),
          )
        response.statusCode = 400
        response.end(JSON.stringify({ error: 'access_denied' }))
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as Net.AddressInfo
      const codes: device.Code[] = []
      const locks: string[] = []
      const store = Store.file(file)
      const accounts = Accounts.create({
        accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
        chain: 42431,
        clientId: 'cli:acme-example',
        plugins: [device({ onCode: (code) => void codes.push(code) })],
        store: {
          ...store,
          lock(key, fn, options) {
            locks.push(key)
            return store.lock!(key, fn, options)
          },
        },
        url: `http://127.0.0.1:${port}`,
      })
      const signIn = () =>
        accounts.device.signIn().catch((error: unknown) => error)

      try {
        // The user reads the folder but cannot write to it, such as in a read-only home.
        Fs.chmodSync(directory, 0o500)
        const refused = (await signIn()) as NodeJS.ErrnoException
        const before = { codes: codes.length, requests: [...requests] }
        Fs.chmodSync(directory, 0o700)
        const allowed = (await signIn()) as Accounts.RequestError

        expect({ ...before, error: refused.code }).toMatchInlineSnapshot(`
        {
          "codes": 0,
          "error": "EACCES",
          "requests": [],
        }
      `)
        // A folder that the user can write to keeps no file of the check.
        expect({
          codes: codes.length,
          error: allowed.code,
          files: Fs.readdirSync(directory),
        }).toMatchInlineSnapshot(`
        {
          "codes": 1,
          "error": "access_denied",
          "files": [],
        }
      `)
        // Both sign-ins take one key, so a lock file that a crash leaves goes at the next sign-in.
        expect(locks).toMatchInlineSnapshot(`
        [
          "tempo-id:device:writable",
          "tempo-id:device:writable",
        ]
      `)
      } finally {
        Fs.chmodSync(directory, 0o700)
        Fs.rmSync(directory, { force: true, recursive: true })
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    },
  )

  test('signIn keeps the configured chain and requests a code, when the stored chain selection of a store that parses each entry alone holds no valid JSON', async () => {
    const database = new PGlite()
    const store = Store.postgres({
      query: (text, values) => database.query(text, [...values]),
    })
    await store.setItem('seed', true)
    await database.query(
      'insert into tempo_id_store (key, value) values ($1, $2)',
      [
        'tempo-id:session:["http://127.0.0.1:9","cli:acme-example",42431]:chain',
        '{"chain',
      ],
    )
    const accounts = create(store)

    const error = await accounts.device
      .signIn()
      .catch((error: unknown) => error)

    // Nothing listens at the URL, so the code request rejects.
    expect(String(error)).toMatchInlineSnapshot(
      `"Accounts.RequestError: The code request received no response. Check the connection, and request a new code."`,
    )
  })

  test('poll throws RequestError with status 0 when the poll receives no response', async () => {
    const accounts = create()

    const error = await accounts.device
      .poll({
        accessKey: {
          publicKey: PublicKey.toHex(
            P256.getPublicKey({ privateKey: P256.randomPrivateKey() }),
          ),
          type: 'p256',
        },
        deviceCode: 'code',
      })
      .catch((error: unknown) => error)

    expect(error).toMatchInlineSnapshot(
      `[Accounts.RequestError: The poll received no response. Check the connection, and poll again.]`,
    )
    expect((error as Accounts.RequestError).status).toMatchInlineSnapshot(`0`)
  })

  test('signIn sends its first poll one interval after the code response, so the time in onCode counts toward the interval', async () => {
    // The server answers the code request with an interval of 1 second, and denies each poll, so
    // the sign-in ends at its first poll.
    const times: { code?: number; poll?: number; shown?: number } = {}
    const server = Http.createServer((request, response) => {
      request.resume()
      response.setHeader('content-type', 'application/json')
      if (request.url === '/device/code') {
        times.code = performance.now()
        response.end(
          JSON.stringify({
            device_code: 'code',
            expires_in: 60,
            interval: 1,
            user_code: 'BCDF-GHJK',
            verification_uri: 'https://id.tempo.xyz/device',
            verification_uri_complete:
              'https://id.tempo.xyz/device?code=BCDF-GHJK',
          }),
        )
        return
      }
      times.poll ??= performance.now()
      response.statusCode = 400
      response.end(JSON.stringify({ error: 'access_denied' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    // The app shows the code for one interval, such as while it opens the browser.
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [
        device({
          async onCode() {
            await expect
              .poll(() => performance.now() - times.code!, { timeout: 5_000 })
              .toBeGreaterThanOrEqual(1_000)
            times.shown = performance.now()
          },
        }),
      ],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    try {
      const error = await accounts.device
        .signIn()
        .catch((error: unknown) => error)

      expect((error as Accounts.RequestError).code).toMatchInlineSnapshot(
        `"access_denied"`,
      )
      // RFC 8628 §3.5 keeps one interval between the code response and the first poll. The time in
      // onCode already passed it, so the poll follows onCode within an interval.
      expect(times.poll! - times.code! >= 1_000).toMatchInlineSnapshot(`true`)
      expect(times.poll! - times.shown! < 1_000).toMatchInlineSnapshot(`true`)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test.each([
    [
      'organization_app_access_required',
      'Organization app access required: app_1 signs in only for an organization that holds access to it, and the sign-in has none. Name the organization in `organization`.',
    ],
    [
      'organization_membership_required',
      'Organization membership required: the signed-in user is not a member of org_7Hq2LmN9pR4sT6vW8xY0zA1b. Sign in with a member account, or ask an organization admin for an invitation.',
    ],
    [
      'sso_required',
      'SSO required: org_7Hq2LmN9pR4sT6vW8xY0zA1b requires sign-in through its SSO provider. Sign in through the organization SSO provider.',
    ],
  ])(
    'signIn throws %s with its description when the token endpoint refuses the organization of an approved code',
    async (reason, description) => {
      const directory = await Fs.promises.mkdtemp(
        Path.join(Os.tmpdir(), 'device-'),
      )
      // The token endpoint answers such a refusal as `invalid_grant`, without a `reason`.
      const server = Http.createServer((request, response) => {
        request.resume()
        response.setHeader('content-type', 'application/json')
        if (request.url === '/device/code') {
          response.end(
            JSON.stringify({
              device_code: 'code',
              expires_in: 60,
              interval: 0.05,
              user_code: 'BCDF-GHJK',
              verification_uri: 'https://id.tempo.xyz/device',
            }),
          )
          return
        }
        response.statusCode = 400
        response.end(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: description,
          }),
        )
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      const { port } = server.address() as Net.AddressInfo
      const accounts = Accounts.create({
        accessKey: false,
        clientId: 'app_1',
        plugins: [device({ onCode: () => {} })],
        store: Store.file(Path.join(directory, 'session.json')),
        url: `http://127.0.0.1:${port}`,
      })

      try {
        const error = (await accounts.device
          .signIn()
          .catch((error: unknown) => error)) as Accounts.RequestError

        expect(error.message === description).toMatchInlineSnapshot(`true`)
        expect(error.reason === reason).toMatchInlineSnapshot(`true`)
        expect(error.code).toMatchInlineSnapshot(`"invalid_grant"`)
        expect(error.field).toMatchInlineSnapshot(`"organization"`)
      } finally {
        server.closeAllConnections()
        await Promise.all([
          new Promise((resolve) => server.close(resolve)),
          Fs.promises.rm(directory, { force: true, recursive: true }),
        ])
      }
    },
  )

  test('signIn rejects at expiry without a poll when onCode stays pending', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-device-'))
    const paths: string[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      paths.push(request.url ?? '')
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          device_code: 'code',
          expires_in: 1,
          user_code: 'BCDF-GHJK',
          verification_uri: 'https://id.tempo.xyz/device',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => new Promise<void>(() => {}) })],
      store: Store.file(Path.join(directory, 'session.json')),
      url: `http://127.0.0.1:${port}`,
    })

    try {
      const error = await accounts.device
        .signIn({ signal: AbortSignal.timeout(3_000) })
        .catch((error: unknown) => error)

      expect(error).toMatchInlineSnapshot(
        `[Accounts.RequestError: Device code expired. Request a new code.]`,
      )
      expect((error as Accounts.RequestError).code).toMatchInlineSnapshot(
        `"expired_token"`,
      )
      expect(paths).toMatchInlineSnapshot(`
        [
          "/device/code",
        ]
      `)
      expect(await accounts.session.get()).toMatchInlineSnapshot(`undefined`)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('signIn rejects at expiry without a poll when the clock jumps while onCode stays pending', async () => {
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-device-'))
    const paths: string[] = []
    const server = Http.createServer((request, response) => {
      request.resume()
      paths.push(request.url ?? '')
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          device_code: 'code',
          expires_in: 600,
          interval: 1,
          user_code: 'BCDF-GHJK',
          verification_uri: 'https://id.tempo.xyz/device',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    // The clock jumps past the code's expiry after `onCode` starts, as a sleep of the machine does.
    let skipped = 0
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      deviceCodeNow: () => Date.now() + skipped,
      plugins: [
        device({
          onCode: () => {
            setTimeout(() => {
              skipped = 600_000
            }, 100)
            return new Promise<void>(() => {})
          },
        }),
      ],
      store: Store.file(Path.join(directory, 'session.json')),
      url: `http://127.0.0.1:${port}`,
    })

    try {
      const error = await accounts.device
        .signIn({ signal: AbortSignal.timeout(4_000) })
        .catch((error: unknown) => error)

      expect(error).toMatchInlineSnapshot(
        `[Accounts.RequestError: Device code expired. Request a new code.]`,
      )
      expect(paths).toMatchInlineSnapshot(`
        [
          "/device/code",
        ]
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      Fs.rmSync(directory, { force: true, recursive: true })
    }
  })

  test('signIn throws expired_token once the code expires, while a poll receives no response', async () => {
    // The server answers the code request with a code that expires in 2 seconds, and holds each poll
    // open without a response, as a stalled network does.
    const polls: Http.ServerResponse[] = []
    let polled = 0
    const server = Http.createServer((request, response) => {
      if (request.url === '/device/code') {
        request.resume()
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            device_code: 'code',
            expires_in: 2,
            interval: 1,
            user_code: 'BCDF-GHJK',
            verification_uri: 'https://id.tempo.xyz/device',
            verification_uri_complete:
              'https://id.tempo.xyz/device?user_code=BCDF-GHJK',
          }),
        )
        return
      }
      request.resume()
      // The client sends the first poll 1 second after its wait starts, and the code expires 2
      // seconds after the start, so the expiry falls within 1 second after this poll arrives.
      polled ||= Date.now()
      polls.push(response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => {} })],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })

    try {
      const signIn = accounts.device.signIn().catch((error: unknown) => error)
      const result = await signIn
      // The sign-in ends at the expiry, within 1 second after the poll, with room for a slow runner.
      const elapsed = Date.now() - polled

      expect(result).toMatchInlineSnapshot(
        `[Accounts.RequestError: Device code expired. Request a new code.]`,
      )
      expect({
        atExpiry: elapsed < 2_000,
        code: (result as Accounts.RequestError).code,
        polls: polls.length,
      }).toMatchInlineSnapshot(`
        {
          "atExpiry": true,
          "code": "expired_token",
          "polls": 1,
        }
      `)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }, 10_000)

  test('signIn polls again after a poll whose response or body stalls for 25 seconds, such as on a connection that a change of the network ended', async () => {
    // The server stalls the first poll, before its response or within its body, and answers the
    // next one. The code outlives the stall.
    const signIn = async (stall: 'body' | 'response') => {
      let polls = 0
      const server = Http.createServer((request, response) => {
        request.resume()
        response.setHeader('content-type', 'application/json')
        if (request.url === '/device/code') {
          response.end(
            JSON.stringify({
              device_code: 'code',
              expires_in: 35,
              interval: 0.2,
              user_code: 'BCDF-GHJK',
              verification_uri: 'https://id.tempo.xyz/device',
              verification_uri_complete:
                'https://id.tempo.xyz/device?user_code=BCDF-GHJK',
            }),
          )
          return
        }
        response.statusCode = 400
        polls++
        if (polls > 1) response.end(JSON.stringify({ error: 'access_denied' }))
        else if (stall === 'body') response.write('{')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      )
      onTestFinished(() => {
        server.closeAllConnections()
        server.close()
      })
      const { port } = server.address() as Net.AddressInfo
      const accounts = Accounts.create({
        accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
        chain: 42431,
        clientId: 'cli:acme-example',
        plugins: [device({ onCode: () => {} })],
        store: Store.memory(),
        url: `http://127.0.0.1:${port}`,
      })
      const settled = { code: 'pending' }
      // `expect.poll` waits for `settled`, so a sign-in that never settles fails the snapshot, not
      // the test's timeout.
      void accounts.device.signIn().catch((error: Accounts.RequestError) => {
        settled.code = error.code
      })

      // The code expires after 35 seconds, so a sign-in that stays pending then never settles.
      await expect
        .poll(() => settled.code, { interval: 100, timeout: 38_000 })
        .not.toBe('pending')
        .catch(() => undefined)
      return { code: settled.code, polls }
    }

    expect(await Promise.all([signIn('response'), signIn('body')]))
      .toMatchInlineSnapshot(`
      [
        {
          "code": "access_denied",
          "polls": 2,
        },
        {
          "code": "access_denied",
          "polls": 2,
        },
      ]
    `)
  }, 50_000)

  test('signIn lets a poll in flight finish past the expiry of the code, after an abort of signal', async () => {
    // The server answers the code request with a code that expires in 2 seconds, and holds each poll
    // open until the test answers it.
    const polls: {
      request: Http.IncomingMessage
      response: Http.ServerResponse
    }[] = []
    let polled = 0
    const server = Http.createServer((request, response) => {
      request.resume()
      if (request.url === '/device/code') {
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            device_code: 'code',
            expires_in: 2,
            interval: 1,
            user_code: 'BCDF-GHJK',
            verification_uri: 'https://id.tempo.xyz/device',
            verification_uri_complete:
              'https://id.tempo.xyz/device?user_code=BCDF-GHJK',
          }),
        )
        return
      }
      // The client sends the first poll 1 second after its wait starts, and the code expires 2
      // seconds after the start, so the expiry falls within 1 second after this poll arrives.
      polled ||= Date.now()
      polls.push({ request, response })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const accounts = Accounts.create({
      accessKey: { expiry: '7d', limits: [{ limit: '100', token: 'ousd' }] },
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => {} })],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })
    const controller = new AbortController()

    try {
      let settled = false
      const signIn = accounts.device
        .signIn({ signal: controller.signal })
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true
        })
      await expect.poll(() => polls.length, { timeout: 5_000 }).toBe(1)
      const [poll] = polls
      let closed = false
      poll!.response.on('close', () => {
        closed = true
      })
      controller.abort(new Error('Signed out.'))
      // The poll stays open past the expiry of the code, so each read until then finds it open.
      await expect
        .poll(
          () => {
            if (closed || settled) return 'ended'
            return Date.now() - polled > 1_250 ? 'expired' : 'waiting'
          },
          { interval: 50, timeout: 5_000 },
        )
        .not.toBe('waiting')

      expect({ closed, settled }).toMatchInlineSnapshot(`
        {
          "closed": false,
          "settled": false,
        }
      `)

      poll!.response.statusCode = 400
      poll!.response.setHeader('content-type', 'application/json')
      poll!.response.end(JSON.stringify({ error: 'authorization_pending' }))

      expect(await signIn).toMatchInlineSnapshot(`[Error: Signed out.]`)
      expect(polls.length).toMatchInlineSnapshot(`1`)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }, 10_000)

  test('fundGuest rejects with the reason of signal, for an abort while the body of the code response stalls', async () => {
    // The server sends the headers of a response, and never its body.
    const sockets: Net.Socket[] = []
    const server = Net.createServer((socket) => {
      sockets.push(socket)
      socket.once('data', () =>
        socket.write(
          'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{',
        ),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [device({ onCode: () => {} })],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })
    const controller = new AbortController()

    try {
      const fund = accounts.device
        .fundGuest({
          chainId: 42431,
          funding: { amount: '5', token: 'ousd' },
          guest: 'guest-request',
          signal: controller.signal,
        })
        .catch((error: unknown) => error)
      await expect.poll(() => sockets.length).toBe(1)
      await expect.poll(() => sockets[0]?.bytesWritten ?? 0).toBeGreaterThan(0)
      controller.abort(new Error('Timed out.'))
      const error = await fund

      expect(error).toMatchInlineSnapshot(`[Error: Timed out.]`)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('fundGuest rejects at once with the reason of signal while onCode stalls, and removes its abort listener', async () => {
    const server = Http.createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            expires_in: 600,
            interval: 5,
            user_code: 'ABCD-EFGH',
            verification_uri: 'https://id.tempo.xyz/device',
            verification_uri_complete:
              'https://id.tempo.xyz/device?user_code=ABCD-EFGH',
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as Net.AddressInfo
    const codes: device.Code[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const accounts = Accounts.create({
      chain: 42431,
      clientId: 'cli:acme-example',
      plugins: [
        device({
          onCode: async (code) => {
            codes.push(code)
            await gate
          },
        }),
      ],
      store: Store.memory(),
      url: `http://127.0.0.1:${port}`,
    })
    const controller = new AbortController()

    try {
      let settledBeforeRelease = false
      const fund = accounts.device
        .fundGuest({
          chainId: 42431,
          funding: { amount: '5', token: 'ousd' },
          guest: 'guest-request',
          signal: controller.signal,
        })
        .then(
          () => {
            settledBeforeRelease = true
            return 'resolved'
          },
          (error: unknown) => {
            settledBeforeRelease = true
            return error
          },
        )
      await expect.poll(() => codes.length).toBe(1)
      controller.abort(new Error('Timed out.'))
      await new Promise((resolve) => setImmediate(resolve))
      const settled = settledBeforeRelease
      release()
      const result = await fund

      expect({
        listeners: Events.getEventListeners(controller.signal, 'abort').length,
        result,
        settled,
      }).toMatchInlineSnapshot(`
        {
          "listeners": 0,
          "result": [Error: Timed out.],
          "settled": true,
        }
      `)
    } finally {
      release()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
