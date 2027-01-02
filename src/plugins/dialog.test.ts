/**
 * Runs the dialog plugin's machines of a page with `backend` on their own, with no frame: the
 * preload, its outcomes, its held result, and a sign-in that cancels it, the read of a `session`
 * call, and the machine of the instance's sign-ins and reads. A sign-out ends the session of a real
 * `backend` instance. Without `backend`, `dialog.session`
 * renews a stored session whose access key expired, against a `fetch` that answers as Tempo ID.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Esbuild from 'esbuild'
import { Base64 } from 'ox'
import { createActor, fromPromise, waitFor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as DefaultAccounts from '../internal/DefaultAccounts.js'
import type { PageSession } from '../internal/handlers/Backend.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import * as Store from '../Store.js'
import { machines } from './dialog.js'
import { dialog } from './index.js'

describe('dialog', () => {
  test('refuses signIn and signMessage outside a page, such as in Node, also with `backend`, with `Actions.dialog.PageRequiredError`', async () => {
    const options = {
      accessKey: { expiry: '1d', limits: [{ limit: '10', token: 'ousd' }] },
      chain: 42431,
      clientId: 'https://app.example',
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    } as const
    const accounts = Accounts.create({ ...options, plugins: [dialog()] })
    const backend = Accounts.create({
      ...options,
      plugins: [dialog({ backend: true })],
    })
    const message = (error: Error) => `${error.name}: ${error.message}`

    const errors = await Promise.all([
      accounts.dialog.signIn().catch(message),
      accounts.dialog.signMessage({ message: 'Approve' }).catch(message),
      backend.dialog.signIn().catch(message),
      backend.dialog.signMessage({ message: 'Approve' }).catch(message),
    ])

    expect(errors).toMatchInlineSnapshot(`
      [
        "Actions.dialog.PageRequiredError: No browser page: the sign-in shows in a frame or a popup, which only a page opens. Outside a page, sign in with the \`device\` plugin.",
        "Actions.dialog.PageRequiredError: No browser page: the sign-in shows in a frame or a popup, which only a page opens. Outside a page, sign in with the \`device\` plugin.",
        "Actions.dialog.PageRequiredError: No browser page: the sign-in shows in a frame or a popup, which only a page opens. Outside a page, sign in with the \`device\` plugin.",
        "Actions.dialog.PageRequiredError: No browser page: the sign-in shows in a frame or a popup, which only a page opens. Outside a page, sign in with the \`device\` plugin.",
      ]
    `)
  })

  test('preserves private-field receivers on parameters', async () => {
    const page = Accounts.create({
      accessKey: { expiry: '1d', limits: [{ limit: '10', token: 'ousd' }] },
      chain: 42431,
      clientId: 'https://app.example',
      plugins: [dialog()],
      store: Store.memory(),
      url: 'http://127.0.0.1:9',
    })

    class PrivateMessage {
      #value = 'Approve'
      get message() {
        return this.#value
      }
    }
    let readMessage: string | undefined
    class ObservedMessage extends PrivateMessage {
      override get message() {
        readMessage = super.message
        return readMessage
      }
    }

    const signMessagePrivate = await page.dialog
      .signMessage(new ObservedMessage())
      .catch((error: Error) => error.name)

    expect({
      readMessage,
      signMessagePrivate,
    }).toMatchInlineSnapshot(`
      {
        "readMessage": "Approve",
        "signMessagePrivate": "Actions.dialog.PageRequiredError",
      }
    `)
  })
})

describe('dialog.session', () => {
  /**
   * Creates a first-party instance whose store holds a session with an expired access token, and
   * whose `fetch` renews it at `POST /v1/authorize` once `gate` resolves. A plugin's `restore`
   * hook runs `restore`.
   */
  async function create(options: {
    clientId: string
    gate?: Promise<void> | undefined
    instance: 'default' | 'dialog'
    restore?: (() => Promise<void>) | undefined
  }) {
    const { clientId, gate, restore } = options
    const store = Store.memory()
    await store.setItem(
      `tempo-id:session:["http://127.0.0.1:9","${clientId}",42431]`,
      {
        state: {
          session: Session.from({
            accessToken: 'access-expired',
            expiresAt: Date.now() - 60_000,
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    const idToken = [
      {},
      {
        aud: clientId,
        email: 'user@example.com',
        exp: Math.floor(Date.now() / 1000) + 600,
        iss: 'http://127.0.0.1:9',
        sub: 'user_1',
      },
    ]
      .map((part) =>
        Base64.fromString(JSON.stringify(part), { pad: false, url: true }),
      )
      .concat('signature')
      .join('.')
    const authorizing = Promise.withResolvers<void>()
    const requests: string[] = []
    const parameters = {
      accessKey: false,
      chain: 42431,
      clientId,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input))
        requests.push(`${init?.method ?? 'GET'} ${pathname}`)
        if (pathname !== '/v1/authorize') return new Response(null)
        authorizing.resolve()
        await gate
        return Response.json({
          tokens: {
            access_token: 'access-renewed',
            expires_in: 3600,
            id_token: idToken,
            refresh_token: 'refresh-renewed',
          },
          type: 'tokens',
        })
      }) as typeof globalThis.fetch,
      redirectUri: 'https://app.example/',
      store,
      url: 'http://127.0.0.1:9',
    } as const
    const probe = Plugin.from({
      hooks: { restore: async () => await restore?.() },
      id: 'probe',
    })
    const accounts =
      options.instance === 'default'
        ? DefaultAccounts.create({ ...parameters, plugins: [probe] })
        : Accounts.create({ ...parameters, plugins: [dialog(), probe] })
    return { accounts, authorizing: authorizing.promise, requests }
  }

  for (const instance of ['default', 'dialog'] as const) {
    test(`returns the renewed session to a call during the renewal of another call, with the ${instance} plugin`, async () => {
      const gate = Promise.withResolvers<void>()
      const { accounts, authorizing, requests } = await create({
        clientId: `tempo-dialog-concurrent-${instance}`,
        gate: gate.promise,
        instance,
      })

      const first = accounts.dialog.session()
      await authorizing
      const second = accounts.dialog.session()
      gate.resolve()
      const sessions = await Promise.all([first, second])

      expect(sessions.map((session) => session?.accessToken))
        .toMatchInlineSnapshot(`
          [
            "access-renewed",
            "access-renewed",
          ]
        `)
      expect(
        requests.filter((request) => request === 'POST /v1/authorize').length,
      ).toMatchInlineSnapshot(`1`)
    })

    test(`renews a session that an earlier \`session.get\` found expired, with the ${instance} plugin`, async () => {
      const { accounts } = await create({
        clientId: `tempo-dialog-renewing-${instance}`,
        instance,
      })
      // The read empties the expired session, which the instance keeps as the renewing session.
      await accounts.session.get()

      const session = await accounts.dialog.session()

      expect(session?.accessToken).toMatchInlineSnapshot(`"access-renewed"`)
    })

    test(`returns the renewed session to a call that starts before a pending \`restore\` hook of another call's renewal, with the ${instance} plugin`, async () => {
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const { accounts } = await create({
        clientId: `tempo-dialog-hook-${instance}`,
        instance,
        restore: async () => {
          entered.resolve()
          await gate.promise
        },
      })

      // The renewal runs its hooks after the call starts, and the call's read of the store ends
      // while the hook waits.
      const renewal = accounts.session.get({ reauthorize: true })
      const read = accounts.dialog.session()
      await entered.promise
      gate.resolve()
      const sessions = await Promise.all([renewal, read])

      expect(sessions.map((session) => session?.accessToken))
        .toMatchInlineSnapshot(`
          [
            "access-renewed",
            "access-renewed",
          ]
        `)
    })

    test(`returns \`null\` in a plugin's \`restore\` hook, which the renewal around it waits for, with the ${instance} plugin`, async () => {
      let read: (() => Promise<unknown>) | undefined
      const reads: unknown[] = []
      const { accounts } = await create({
        clientId: `tempo-dialog-restore-${instance}`,
        instance,
        restore: async () => void reads.push(await read?.()),
      })
      read = () => accounts.dialog.session()

      const session = await accounts.session.get({ reauthorize: true })

      expect({
        accessToken: session?.accessToken,
        reads,
      }).toMatchInlineSnapshot(`
        {
          "accessToken": "access-renewed",
          "reads": [
            null,
          ],
        }
      `)
    })

    test(`returns \`null\` in a plugin's \`restore\` hook of a third-party app, which renews nothing, with the ${instance} plugin`, async () => {
      let read: (() => Promise<unknown>) | undefined
      const reads: unknown[] = []
      const { accounts, requests } = await create({
        clientId: `https://third-party-${instance}.example`,
        instance,
        restore: async () => void reads.push(await read?.()),
      })
      read = () => accounts.dialog.session()

      const session = await accounts.session.get({ reauthorize: true })

      expect({ reads, requests, session }).toMatchInlineSnapshot(`
        {
          "reads": [
            null,
          ],
          "requests": [],
          "session": undefined,
        }
      `)
    })
  }
})

describe('signOut', () => {
  /**
   * Runs `script` in a process of its own, as a page of an app whose server holds the session of the
   * page's cookie, and returns what it returns. `server` is the instance of the server, `page` the
   * one of the page, and `requests` the page's requests. `respond` answers `POST /api/auth/logout`
   * in place of the server.
   */
  async function run(options: {
    respond?: string | undefined
    script: string
  }) {
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: `
          import * as Accounts from '../Accounts.ts'
          import * as Session from '../Session.ts'
          import * as Store from '../Store.ts'
          import { backend } from './backend.ts'
          import { dialog } from './dialog.ts'

          const origin = 'https://app.example'
          globalThis.document = { cookie: '' }
          globalThis.isSecureContext = true
          globalThis.location = new URL(origin)
          globalThis.window = globalThis
          globalThis.IntersectionObserverEntry = class {
            isVisible() {}
          }
          const server = Accounts.create({
            clientId: origin,
            plugins: [backend({ store: Store.memory() })],
            url: 'http://127.0.0.1:9',
          })
          const { id } = await server.backend.save({
            session: Session.from({
              accessToken: 'access-token',
              expiresAt: Date.now() + 3_600_000,
              user: { email: 'user@example.com', id: 'user_1' },
            }),
          })
          const jar = new Map([['__Host-tempo-id.sid', id]])
          const requests = []
          const respond = ${options.respond ?? 'undefined'}
          // The browser's part of a request to the page's own origin: its \`Origin\` and its cookies.
          async function fetch(input, init = {}) {
            const { pathname } = new URL(String(input))
            const method = init.method ?? 'GET'
            requests.push(method + ' ' + pathname)
            if (respond && pathname === '/api/auth/logout') return respond()
            const response = await server.handler.fetch(
              new Request(input, {
                headers: {
                  cookie: [...jar].map((pair) => pair.join('=')).join('; '),
                  origin,
                },
                method,
              }),
            )
            for (const cookie of response.headers.getSetCookie()) {
              const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)
              if (value) jar.set(name, value)
              else jar.delete(name)
            }
            return response
          }
          const page = Accounts.create({
            clientId: origin,
            fetch,
            plugins: [dialog({ backend: true })],
            store: Store.memory(),
            url: 'https://id.example',
          })
          const result = await (async () => {${options.script}})()
          console.log(JSON.stringify(result))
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
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )
    if (result.status !== 0) throw new Error(result.stderr)
    return JSON.parse(result.stdout) as unknown
  }

  test('ends the session of the backend, which its session route returns no more', async () => {
    const result = await run({
      script: `
        const before = await page.dialog.session()
        await page.signOut()
        const after = await page.dialog.session()
        const stored = await server.backend.get({ id })
        return { after, before, requests, stored: stored?.user.email ?? null }
      `,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "after": null,
        "before": {
          "account": null,
          "method": "tempo-id",
          "user": {
            "email": "user@example.com",
            "id": "user_1",
          },
        },
        "requests": [
          "GET /api/auth/session",
          "POST /api/auth/logout",
          "GET /api/auth/session",
        ],
        "stored": null,
      }
    `)
  })

  test('drops the session that the preload holds, so the next read returns none', async () => {
    const result = await run({
      script: `
        // The preload's read settles, and no call takes its result.
        while (requests.length === 0) await new Promise(setImmediate)
        await new Promise(setImmediate)
        await page.signOut()
        return { after: await page.dialog.session(), requests }
      `,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "after": null,
        "requests": [
          "GET /api/auth/session",
          "POST /api/auth/logout",
          "GET /api/auth/session",
        ],
      }
    `)
  })

  test('rejects when the backend fails to end its session', async () => {
    const result = await run({
      respond:
        "() => Response.json({ error: 'temporarily_unavailable' }, { status: 503 })",
      script: `
        return await page.signOut().then(
          () => 'resolved',
          ({ code, name, status }) => ({ code, name, status }),
        )
      `,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "code": "temporarily_unavailable",
        "name": "Accounts.RequestError",
        "status": 503,
      }
    `)
  })

  test('rejects with status 0 when the backend does not answer', async () => {
    const result = await run({
      respond: "() => Promise.reject(new TypeError('Failed to fetch'))",
      script: `
        return await page.signOut().then(
          () => 'resolved',
          ({ code, name, status }) => ({ code, name, status }),
        )
      `,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "name": "Accounts.RequestError",
        "status": 0,
      }
    `)
  })
})

describe('machines.preload', () => {
  describe('machine', () => {
    const session = {
      account: '0x0000000000000000000000000000000000000001',
      method: 'tempo-id',
      user: { email: 'user@example.com' },
    } as unknown as PageSession
    const failure = new Error('read')

    test('reaches every state along its shortest paths, and holds a result only in a held state', () => {
      // The traversal runs no invoked read or timer, so it offers their outcomes as events, each
      // only in the state where the runner delivers it. The cast admits the outcome events, which
      // `machines.preload.Event` leaves out.
      type Offer = (
        state: machines.preload.Snapshot,
      ) => machines.preload.Event[]
      const reading = (state: machines.preload.Snapshot) =>
        state.matches('reading')
      const events = {
        'session.take': (state) =>
          state.hasTag('held') ? [{ type: 'session.take' }] : [],
        'signIn.start': (state) =>
          reading(state) || state.hasTag('held')
            ? [{ type: 'signIn.start' }]
            : [],
        'signOut.start': (state) =>
          reading(state) || state.hasTag('held')
            ? [{ type: 'signOut.start' }]
            : [],
        'xstate.after.heldFor': (state) =>
          state.hasTag('held')
            ? ([
                { type: `xstate.after.heldFor.preload.${String(state.value)}` },
              ] as unknown as machines.preload.Event[])
            : [],
        'xstate.done.actor.read': (state) =>
          reading(state)
            ? ([
                { output: { at: 0, session }, type: 'xstate.done.actor.read' },
                {
                  output: { at: 0, session: null },
                  type: 'xstate.done.actor.read',
                },
                {
                  output: { at: 0, error: failure },
                  type: 'xstate.done.actor.read',
                },
              ] as unknown as machines.preload.Event[])
            : [],
        'xstate.error.actor.read': (state) =>
          reading(state)
            ? ([
                { error: new Error('abort'), type: 'xstate.error.actor.read' },
              ] as unknown as machines.preload.Event[])
            : [],
      } satisfies Record<
        | machines.preload.Event['type']
        | 'xstate.after.heldFor'
        | 'xstate.done.actor.read'
        | 'xstate.error.actor.read',
        Offer
      >
      const paths = getShortestPaths(machines.preload, {
        events: (state) =>
          Object.values(events).flatMap<machines.preload.Event>(
            (offer: Offer) => offer(state),
          ),
      })
      // Each state handles each event that it offers, and each event type is offered somewhere,
      // also the timer of each held state.
      const offered = paths.map((path) =>
        Object.entries(events).flatMap(([type, offer]: [string, Offer]) =>
          offer(path.state).map(
            (event) => [type, path.state.can(event)] as const,
          ),
        ),
      )
      expect(offered.flat().every(([, handled]) => handled)).toBe(true)
      expect([...new Set(offered.flat().map(([type]) => type))].sort()).toEqual(
        Object.keys(events).sort(),
      )

      const ends = paths.map((path) => path.state)

      expect(
        ends.map((state) => [
          String(state.value),
          machines.held(state, { now: 0 }),
          state.can({ type: 'session.take' }),
          state.can({ type: 'signIn.start' }),
        ]),
      ).toMatchInlineSnapshot(`
        [
          [
            "reading",
            false,
            false,
            true,
          ],
          [
            "cancelled",
            false,
            false,
            false,
          ],
          [
            "signedIn",
            true,
            true,
            true,
          ],
          [
            "signedOut",
            true,
            true,
            true,
          ],
          [
            "failed",
            true,
            true,
            true,
          ],
          [
            "loaded",
            false,
            false,
            false,
          ],
          [
            "released",
            false,
            false,
            false,
          ],
        ]
      `)
      expect(
        ends.every(
          (state) =>
            state.hasTag('held') === (state.context.at !== undefined) &&
            state.matches('signedIn') === (state.context.session !== null) &&
            state.matches('failed') === (state.context.error !== undefined),
        ),
      ).toBe(true)
    })

    const cases = [
      {
        expected: ['signedIn', [], session, undefined],
        name: 'loads no frame for a session of the backend, and holds it',
        read: { at: 1, session },
      },
      {
        expected: ['signedOut', ['load'], null, undefined],
        name: 'loads the frame without a session of the backend, and holds its null',
        read: { at: 1, session: null },
      },
      {
        expected: ['failed', ['load'], null, failure],
        name: 'loads the frame after a failed read, and holds its error',
        read: { at: 1, error: failure },
      },
    ] as const

    for (const entry of cases)
      test(entry.name, async () => {
        const loads: string[] = []
        const actor = createActor(
          machines.preload.provide({
            actions: { load: () => void loads.push('load') },
            actors: {
              read: fromPromise<machines.preload.Read>(() =>
                Promise.resolve(entry.read),
              ),
            },
          }),
        ).start()

        const snapshot = await waitFor(
          actor,
          (state) => !state.matches('reading'),
        )

        expect([
          snapshot.value,
          loads,
          snapshot.context.session,
          snapshot.context.error,
        ]).toEqual(entry.expected)
        actor.stop()
      })

    const takes = [
      {
        expected: 'released',
        name: 'releases the held session at the first take',
        read: { at: 1, session },
      },
      {
        expected: 'loaded',
        name: 'releases the held null of a signed-out page at the first take',
        read: { at: 1, session: null },
      },
      {
        expected: 'loaded',
        name: 'releases the held error of a failed read at the first take',
        read: { at: 1, error: failure },
      },
    ] as const

    for (const entry of takes)
      test(entry.name, async () => {
        const actor = createActor(
          machines.preload.provide({
            actors: {
              read: fromPromise<machines.preload.Read>(() =>
                Promise.resolve(entry.read),
              ),
            },
          }),
        ).start()
        await waitFor(actor, (state) => state.hasTag('held'))

        actor.send({ type: 'session.take' })

        const snapshot = actor.getSnapshot()
        expect([
          snapshot.value,
          machines.held(snapshot, { now: 1 }),
          snapshot.context,
        ]).toEqual([
          entry.expected,
          false,
          { at: undefined, error: undefined, session: null },
        ])
      })

    test('holds no result past its time, also before a late timer fires', async () => {
      const actor = createActor(
        machines.preload.provide({
          actors: {
            read: fromPromise<machines.preload.Read>(() =>
              Promise.resolve({ at: 1_000, session }),
            ),
          },
        }),
      ).start()

      const snapshot = await waitFor(actor, (state) => state.hasTag('held'))

      expect([
        machines.held(snapshot, { now: 1_000 }),
        machines.held(snapshot, { now: 10_999 }),
        machines.held(snapshot, { now: 11_000 }),
      ]).toMatchInlineSnapshot(`
        [
          true,
          true,
          false,
        ]
      `)
      actor.stop()
    })

    test('releases the held session once its time runs out', async () => {
      const actor = createActor(
        machines.preload.provide({
          actors: {
            read: fromPromise<machines.preload.Read>(() =>
              Promise.resolve({ at: 1, session }),
            ),
          },
          delays: { heldFor: 0 },
        }),
      ).start()

      const snapshot = await waitFor(actor, (state) => state.status === 'done')

      expect([snapshot.value, snapshot.context]).toMatchInlineSnapshot(`
        [
          "released",
          {
            "at": undefined,
            "error": undefined,
            "session": null,
          },
        ]
      `)
    })

    for (const type of ['signIn.start', 'signOut.start'] as const)
      test(`stops the read at ${type}, which aborts its request, and loads no frame`, () => {
        const loads: string[] = []
        const signals: AbortSignal[] = []
        const actor = createActor(
          machines.preload.provide({
            actions: { load: () => void loads.push('load') },
            actors: {
              read: fromPromise<machines.preload.Read>(({ signal }) => {
                signals.push(signal)
                return new Promise(() => {})
              }),
            },
          }),
        ).start()

        actor.send({ type })

        expect([
          actor.getSnapshot().value,
          loads,
          signals.map((signal) => signal.aborted),
        ]).toMatchInlineSnapshot(`
        [
          "cancelled",
          [],
          [
            true,
          ],
        ]
      `)
      })
  })
})

describe('machines.read', () => {
  describe('machine', () => {
    test('reaches every state along its shortest paths, and rests in a final state after the read', () => {
      // The traversal runs no invoked read, so it offers the read's outcomes as events, only in
      // `reading`. The cast admits the outcome events, which `machines.read.Event` leaves out.
      type Offer = (state: machines.read.Snapshot) => machines.read.Event[]
      const reading = (state: machines.read.Snapshot) =>
        state.matches('reading')
      const events = {
        'signIn.start': (state) =>
          reading(state) ? [{ type: 'signIn.start' }] : [],
        'xstate.done.actor.read': (state) =>
          reading(state)
            ? ([
                { output: null, type: 'xstate.done.actor.read' },
              ] as unknown as machines.read.Event[])
            : [],
        'xstate.error.actor.read': (state) =>
          reading(state)
            ? ([
                { error: new Error('read'), type: 'xstate.error.actor.read' },
              ] as unknown as machines.read.Event[])
            : [],
      } satisfies Record<
        | machines.read.Event['type']
        | 'xstate.done.actor.read'
        | 'xstate.error.actor.read',
        Offer
      >
      const paths = getShortestPaths(machines.read, {
        events: (state) =>
          Object.values(events).flatMap<machines.read.Event>((offer: Offer) =>
            offer(state),
          ),
      })
      // Each state handles each event that it offers, and each event type is offered somewhere,
      // also the timer of each held state.
      const offered = paths.map((path) =>
        Object.entries(events).flatMap(([type, offer]: [string, Offer]) =>
          offer(path.state).map(
            (event) => [type, path.state.can(event)] as const,
          ),
        ),
      )
      expect(offered.flat().every(([, handled]) => handled)).toBe(true)
      expect([...new Set(offered.flat().map(([type]) => type))].sort()).toEqual(
        Object.keys(events).sort(),
      )

      const ends = paths.map((path) => path.state)

      expect(
        ends.map((state) => [
          String(state.value),
          state.can({ type: 'signIn.start' }),
        ]),
      ).toMatchInlineSnapshot(`
        [
          [
            "reading",
            true,
          ],
          [
            "cancelled",
            false,
          ],
          [
            "resolved",
            false,
          ],
          [
            "failed",
            false,
          ],
        ]
      `)
    })

    const session = {
      account: '0x0000000000000000000000000000000000000001',
      method: 'tempo-id',
      user: { email: 'user@example.com' },
    } as never
    const failure = new Error('read')
    const cases = [
      {
        expected: ['resolved', session],
        name: 'returns the session of the backend',
        read: () => Promise.resolve(session),
      },
      {
        expected: ['resolved', null],
        name: 'returns null without a session of the backend',
        read: () => Promise.resolve(null),
      },
      {
        expected: ['failed', failure],
        name: 'rejects with the error of a failed read',
        read: () => Promise.reject(failure),
      },
    ] as const

    for (const entry of cases)
      test(entry.name, async () => {
        const actor = createActor(
          machines.read.provide({
            actors: { read: fromPromise<PageSession | null>(entry.read) },
          }),
        ).start()

        const snapshot = await waitFor(
          actor,
          (state) => state.status === 'done',
        )
        const value = (() => {
          try {
            return machines.session(snapshot)
          } catch (error) {
            return error
          }
        })()

        expect([snapshot.value, value]).toEqual(entry.expected)
      })

    test('stops the read at a sign-in, which aborts its request, and rejects with an AbortError', () => {
      const signals: AbortSignal[] = []
      const actor = createActor(
        machines.read.provide({
          actors: {
            read: fromPromise(({ signal }) => {
              signals.push(signal)
              return new Promise<null>(() => {})
            }),
          },
        }),
      ).start()

      actor.send({ type: 'signIn.start' })

      const snapshot = actor.getSnapshot()
      expect([
        snapshot.value,
        signals.map((signal) => signal.aborted),
        (() => {
          try {
            return machines.session(snapshot)
          } catch (error) {
            return (error as DOMException).name
          }
        })(),
      ]).toMatchInlineSnapshot(`
        [
          "cancelled",
          [
            true,
          ],
          "AbortError",
        ]
      `)
    })
  })
})

describe('machines.backend', () => {
  describe('machine', () => {
    const session = {
      account: '0x0000000000000000000000000000000000000001',
      method: 'tempo-id',
      user: { email: 'user@example.com' },
    } as unknown as PageSession

    test('reaches every state along its shortest paths, and holds the reads and sign-ins it runs', () => {
      // The runner sends `session.read` only in `idle`, since `signingIn` refuses the call, and
      // `session.done` only for a read that runs, so each state offers only those events.
      const events = {
        'session.done': (state: machines.backend.Snapshot) =>
          state.context.reads.map((id) => ({
            id,
            type: 'session.done' as const,
          })),
        'session.read': (state: machines.backend.Snapshot) =>
          state.matches('idle') && state.context.reads.length === 0
            ? [{ id: 'read', type: 'session.read' as const }]
            : [],
        'signIn.end': (state: machines.backend.Snapshot) =>
          state.context.signIns > 0 ? [{ type: 'signIn.end' as const }] : [],
        'signIn.start': (state: machines.backend.Snapshot) =>
          state.context.signIns < 2 ? [{ type: 'signIn.start' as const }] : [],
      } satisfies Record<
        machines.backend.Event['type'],
        (state: machines.backend.Snapshot) => machines.backend.Event[]
      >
      const paths = getShortestPaths(machines.backend, {
        events: (state) =>
          Object.values(events).flatMap<machines.backend.Event>((offer) =>
            offer(state),
          ),
        serializeState: (state) =>
          JSON.stringify([
            state.value,
            state.context.reads,
            state.context.signIns,
          ]),
      })

      const ends = paths.map((path) => path.state)

      expect(
        ends.map((state) => [
          String(state.value),
          state.context.reads,
          state.context.signIns,
          machines.signingIn(state),
        ]),
      ).toMatchInlineSnapshot(`
        [
          [
            "idle",
            [],
            0,
            false,
          ],
          [
            "idle",
            [
              "read",
            ],
            0,
            false,
          ],
          [
            "signingIn",
            [],
            1,
            true,
          ],
          [
            "signingIn",
            [
              "read",
            ],
            1,
            true,
          ],
          [
            "signingIn",
            [],
            2,
            true,
          ],
          [
            "signingIn",
            [
              "read",
            ],
            2,
            true,
          ],
        ]
      `)
      expect(
        ends.every(
          (state) => machines.signingIn(state) === state.context.signIns > 0,
        ),
      ).toBe(true)
      expect(
        (Object.keys(events) as machines.backend.Event['type'][]).every(
          (type) =>
            ends.some((state) =>
              state.can(
                (type.startsWith('session')
                  ? { id: 'read', type }
                  : { type }) as machines.backend.Event,
              ),
            ),
        ),
      ).toBe(true)
    })

    test('stays signingIn until the last of overlapping sign-ins ends', () => {
      const actor = createActor(machines.backend).start()

      actor.send({ type: 'signIn.start' })
      actor.send({ type: 'signIn.start' })
      actor.send({ type: 'signIn.end' })
      const overlapped = actor.getSnapshot()
      actor.send({ type: 'signIn.end' })

      expect([
        [overlapped.value, overlapped.context.signIns],
        [actor.getSnapshot().value, actor.getSnapshot().context.signIns],
      ]).toMatchInlineSnapshot(`
        [
          [
            "signingIn",
            1,
          ],
          [
            "idle",
            0,
          ],
        ]
      `)
    })

    test('returns the session of a child read, and stops the child once the call takes it', async () => {
      const actor = createActor(
        machines.backend.provide({
          actors: {
            read: machines.read.provide({
              actors: {
                read: fromPromise<PageSession | null>(() =>
                  Promise.resolve(session),
                ),
              },
            }),
          },
        }),
      ).start()

      actor.send({ id: 'read', type: 'session.read' })
      const snapshot = await waitFor(
        machines.reader(actor.getSnapshot(), { id: 'read' }),
        (state) => state.status === 'done',
      )
      actor.send({ id: 'read', type: 'session.done' })

      expect([
        machines.session(snapshot),
        Object.keys(actor.getSnapshot().children),
      ]).toEqual([session, []])
    })

    test('cancels each child read at a sign-in, which aborts its request', () => {
      const signals: AbortSignal[] = []
      const actor = createActor(
        machines.backend.provide({
          actors: {
            read: machines.read.provide({
              actors: {
                read: fromPromise<PageSession | null>(({ signal }) => {
                  signals.push(signal)
                  return new Promise(() => {})
                }),
              },
            }),
          },
        }),
      ).start()
      actor.send({ id: 'first', type: 'session.read' })
      actor.send({ id: 'second', type: 'session.read' })

      actor.send({ type: 'signIn.start' })

      const reads = ['first', 'second'].map((id) =>
        machines.reader(actor.getSnapshot(), { id }).getSnapshot(),
      )
      expect([
        actor.getSnapshot().value,
        reads.map((read) => read.value),
        signals.map((signal) => signal.aborted),
      ]).toMatchInlineSnapshot(`
        [
          "signingIn",
          [
            "cancelled",
            "cancelled",
          ],
          [
            true,
            true,
          ],
        ]
      `)
    })
  })
})
