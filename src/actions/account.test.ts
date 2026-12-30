/**
 * Tests that the account actions that send a credential to Tempo ID follow no redirect, so a redirect never
 * sends the request on to another origin, that a stalled disconnection settles, and the machine of an approval page's readiness and its
 * guest account's one signature.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createActor, fromPromise, waitFor } from 'xstate'
import { getShortestPaths } from 'xstate/graph'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Session from '../Session.js'
import * as AccountActions from './account.js'
import { machines } from './account.js'

describe('Actions.account.claim', () => {
  test('returns an undefined `transactionHash` for a recovered claim whose transaction the chain does not hold', async () => {
    // Tempo ID answers `transaction_hash: null` for a claim that landed before an earlier
    // submission's response, such as a sponsored one.
    const auth = Accounts.from({
      clientId: 'client_test',
      fetch: () =>
        Promise.resolve(
          Response.json({
            access_key: null,
            account: '0x7a3f9c2b1e5d8a4f6c0b3e7d9a2f5c8b1e4d7a0f',
            chain_id: 42431,
            transaction_hash: null,
          }),
        ),
      url: 'http://127.0.0.1:9',
    })

    const receipt = await AccountActions.claim(auth, {
      id: 'claim_test',
      signature: '0x00',
    })

    expect(receipt).toMatchInlineSnapshot(`
      {
        "accessKey": undefined,
        "account": "0x7a3f9c2b1e5d8a4f6c0b3e7d9a2f5c8b1e4d7a0f",
        "chainId": 42431,
        "transactionHash": undefined,
      }
    `)
  })
})

describe('Actions.account.connection', () => {
  test('throws `server_error` with status 0 for a read without a response', async () => {
    // Nothing listens on port 9, so the request receives no response.
    const auth = Accounts.from({
      clientId: 'client_test',
      url: 'http://127.0.0.1:9',
    })

    const error = (await AccountActions.connection(auth, {
      accessToken: 'token',
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      code: error.code,
      error,
      status: error.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "error": [Accounts.RequestError: The connection read received no response. Check the connection, and read the connection again.],
        "status": 0,
      }
    `)
  })

  test('throws `server_error` with the response status, not a TypeError, for a success response without access keys', async () => {
    const errors = await malformed((auth) =>
      AccountActions.connection(auth, { accessToken: 'token' }),
    )

    expect(errors).toMatchInlineSnapshot(`
      {
        ""ok"": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`accessKeys\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
        "null": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`accessKeys\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
        "{}": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`accessKeys\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
      }
    `)
  })

  test('follows no redirect', async () => {
    const { auth, requests } = recording()

    await AccountActions.connection(auth, { accessToken: 'token' }).catch(
      () => undefined,
    )

    expect(requests).toMatchInlineSnapshot(`
      [
        "/v1/connection redirect=manual",
      ]
    `)
  })
})

describe('Actions.account.connections', () => {
  test('throws `server_error` with status 0 for a read without a response', async () => {
    // Nothing listens on port 9, so the request receives no response.
    const auth = Accounts.from({
      clientId: 'client_test',
      url: 'http://127.0.0.1:9',
    })

    const error = (await AccountActions.connections(auth).catch(
      (error: unknown) => error,
    )) as Accounts.RequestError

    expect({
      code: error.code,
      error,
      status: error.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "error": [Accounts.RequestError: The read of the connections received no response. Check the connection, and read the connections again.],
        "status": 0,
      }
    `)
  })

  test('throws `server_error` with the response status, not a TypeError, for a success response without connections', async () => {
    const errors = await malformed((auth) => AccountActions.connections(auth))

    expect(errors).toMatchInlineSnapshot(`
      {
        ""ok"": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`connections\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
        "null": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`connections\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
        "{}": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`connections\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
      }
    `)
  })

  test('follows no redirect', async () => {
    const { auth, requests } = recording()

    await AccountActions.connections(auth).catch(() => undefined)

    expect(requests).toMatchInlineSnapshot(`
      [
        "/v1/account/connections redirect=manual",
      ]
    `)
  })
})

describe('Actions.account.disconnect', () => {
  test('throws `server_error` with status 0 for a disconnection without a response', async () => {
    // Nothing listens on port 9, so the request receives no response.
    const auth = Accounts.from({
      clientId: 'client_test',
      url: 'http://127.0.0.1:9',
    })

    const error = (await AccountActions.disconnect(auth, {
      accessToken: 'token',
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      code: error.code,
      error,
      status: error.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "error": [Accounts.RequestError: The disconnection received no response. Check the connection, and disconnect again.],
        "status": 0,
      }
    `)
  })

  test('throws `server_error` with status 0 after 25 seconds for a disconnection whose response stalls', async () => {
    // The server accepts the request and never answers, as a stalled network does.
    const server = Http.createServer(() => {})
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => {
      server.closeAllConnections()
      server.close()
    })
    const { port } = server.address() as AddressInfo
    const auth = Accounts.from({
      clientId: 'client_test',
      url: `http://127.0.0.1:${port}`,
    })

    const result = await Promise.race([
      AccountActions.disconnect(auth, { accessToken: 'token' }).catch(
        (error: Accounts.RequestError) => ({
          code: error.code,
          status: error.status,
        }),
      ),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 30_000)),
    ])

    expect(result).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "status": 0,
      }
    `)
  }, 35_000)
})

describe('Actions.account.get', () => {
  test('throws `server_error` with status 0 for a read without a response', async () => {
    // Nothing listens on port 9, so the read receives no response.
    const auth = Accounts.from({
      clientId: 'client_test',
      url: 'http://127.0.0.1:9',
    })

    const error = (await AccountActions.get(auth, {
      accessToken: 'token',
    }).catch((error: unknown) => error)) as Accounts.RequestError

    expect({
      code: error.code,
      error,
      status: error.status,
    }).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "error": [Accounts.RequestError: The account read received no response. Check the connection, and read the account again.],
        "status": 0,
      }
    `)
  })

  test('throws `server_error` with the response status, not a TypeError, for a success response without accounts', async () => {
    const errors = await malformed((auth) =>
      AccountActions.get(auth, { accessToken: 'token' }),
    )

    expect(errors).toMatchInlineSnapshot(`
      {
        ""ok"": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`tempo\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
        "null": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`tempo\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
        "{}": {
          "code": "server_error",
          "error": [Accounts.RequestError: Invalid response: the response holds no list of \`tempo\`. Check the instance's \`url\`, then retry the request.],
          "status": 200,
        },
      }
    `)
  })

  test('follows no redirect', async () => {
    const { auth, requests } = recording()

    await AccountActions.get(auth, { accessToken: 'token' }).catch(
      () => undefined,
    )

    expect(requests).toMatchInlineSnapshot(`
      [
        "/v1/account redirect=manual",
      ]
    `)
  })
})

describe('Actions.account.PageRequiredError', () => {
  test("names the access key's limits and expiry for a payment page that the access key's scopes allow", () => {
    const error = new AccountActions.PageRequiredError({ payment: true })

    expect(error.message).toMatchInlineSnapshot(
      `"No browser window: the payment page opens only from a page. Outside a page, only the session's access key sends a payment, within its limits and before its expiry, so a payment above them needs a sign-in for an access key that holds it."`,
    )
  })

  test("names the access key's scopes, not its limits, for a payment page whose call the access key's scopes refuse", () => {
    const error = new AccountActions.PageRequiredError({
      payment: true,
      scopes: false,
    })

    expect(error.message).toMatchInlineSnapshot(
      `"No browser window: the payment page opens only from a page. Outside a page, the session's access key makes only the calls that its scopes allow, so this payment needs a sign-in for an access key whose scopes allow it."`,
    )
  })

  test("names the payment's token, not an amount, for a payment page whose token the access key's limits leave out", () => {
    const error = new AccountActions.PageRequiredError({
      payment: true,
      token: false,
    })

    expect(error.message).toMatchInlineSnapshot(
      `"No browser window: the payment page opens only from a page. Outside a page, only the session's access key sends a payment, and its limits leave out the payment's token, so this payment needs a sign-in for an access key whose limits name the token."`,
    )
  })
})

describe('Actions.account.updateAccessKey', () => {
  test('refuses an update without limits or scopes instead of returning an approval URL', async () => {
    const { auth, requests } = recording()

    const result = await AccountActions.updateAccessKey(auth, {
      accessKey: '0x9f10000000000000000000000000000000000f08',
      account: '0xff5deded16eb46018387144ff8bf41f26afb41af',
      chainId: 42431,
      mode: 'redirect',
      redirectUri: 'https://app.example/callback',
    }).catch((error: unknown) => {
      if (!(error instanceof Accounts.RequestError)) throw error
      return { field: error.field, reason: error.reason, status: error.status }
    })

    expect({ requests, result }).toMatchInlineSnapshot(`
      {
        "requests": [],
        "result": {
          "field": "update",
          "reason": "invalid_field",
          "status": 0,
        },
      }
    `)
  })

  test('refuses a negative limit and a repeated token before any request', async () => {
    const { auth, requests } = recording()
    const token = '0x20c0000000000000000000000000000000000000'
    const options = {
      accessKey: '0x9f1000000000000000000000000000000000f08',
      account: '0xff5deded16eb46018387144ff8bf41f26afb41af',
      chainId: 42431,
      mode: 'redirect',
    } as const

    const errors = await Promise.all(
      [
        [{ limit: -1n, token }],
        [
          { limit: 1n, token },
          { limit: 2n, token: token.toUpperCase().replace('0X', '0x') },
        ],
        [
          { limit: 1n, token: '0x20c0' },
          { limit: 2n, token: '0x20C0' },
        ],
      ].map((limits) =>
        AccountActions.updateAccessKey(auth, {
          ...options,
          limits: limits as { limit: bigint; token: `0x${string}` }[],
        }).catch((error: unknown) =>
          error instanceof Accounts.RequestError
            ? { field: error.field, reason: error.reason }
            : String(error),
        ),
      ),
    )

    expect({ errors, requests }).toMatchInlineSnapshot(`
      {
        "errors": [
          {
            "field": "limits.0.limit",
            "reason": "invalid_field",
          },
          {
            "field": "limits.1.token",
            "reason": "invalid_field",
          },
          {
            "field": "limits.1.token",
            "reason": "invalid_field",
          },
        ],
        "requests": [],
      }
    `)
  })
})

describe('Actions.account.upgrade', () => {
  test('throws `server_error` with status 0 for an upgrade without a response, before and after the passkey signs', async () => {
    // Tempo ID answers the first `answers` requests with the passkey's step.
    const upgrade = async (answers: number) => {
      let requests = 0
      const auth = Accounts.from({
        clientId: 'client_test',
        fetch: () =>
          requests++ < answers
            ? Promise.resolve(
                Response.json({
                  next: {
                    options: {
                      publicKey: {
                        challenge: `0x${'11'.repeat(32)}`,
                        rpId: 'example.com',
                      },
                    },
                  },
                }),
              )
            : Promise.reject(new TypeError('Failed to fetch')),
        url: 'http://127.0.0.1:9',
      })

      const error = (await AccountActions.upgrade(auth, {
        account: '0x7a3f9c2b1e5d8a4f6c0b3e7d9a2f5c8b1e4d7a0f',
        getFn: () => Promise.resolve(credential()),
      }).catch((error: unknown) => error)) as Accounts.RequestError

      return { code: error.code, error, requests, status: error.status }
    }

    expect(await upgrade(0)).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "error": [Accounts.RequestError: The upgrade received no response. Check the connection, and upgrade the account again.],
        "requests": 1,
        "status": 0,
      }
    `)
    expect(await upgrade(1)).toMatchInlineSnapshot(`
      {
        "code": "server_error",
        "error": [Accounts.RequestError: The upgrade received no response. Check the connection, and upgrade the account again.],
        "requests": 2,
        "status": 0,
      }
    `)
  })
})

/**
 * Returns an instance whose `fetch` records each request's path and redirect mode, then sends it to
 * an address where nothing listens, so each call rejects with no response.
 */
describe('machines.approval', () => {
  const session = Session.from({
    address: '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
    kind: 'guest',
    publicKey: '0x04',
    revision: 1,
  })
  /** The page that posts each transaction, which the machine passes to the signature. */
  const source = { postMessage: () => {} }
  /** The transaction that the page posts. */
  const signature = { id: 1, source, transaction: '0x76' } as const
  /** The machine with a start and a signature that never settle, for the traversal. */
  const traversed = machines.approval.provide({
    actors: {
      sign: fromPromise(() => new Promise<void>(() => {})),
      start: fromPromise(() => new Promise<Session.GuestSession>(() => {})),
    },
  })

  /**
   * Returns the events that the runner sends from `snapshot`, keyed by every event type, and the
   * start's completion and failures, which the invoked actor sends.
   */
  function events(snapshot: machines.approval.Snapshot) {
    const all: Record<
      machines.approval.Event['type'],
      machines.approval.Event | undefined
    > = {
      'challenge.resolve':
        snapshot.context.challenge && snapshot.context.message === undefined
          ? { message: 'Sign in', type: 'challenge.resolve' }
          : undefined,
      'guest.resolve':
        snapshot.context.guest || snapshot.matches({ offer: 'started' })
          ? { type: 'guest.resolve', value: 'request' }
          : undefined,
      'offer.start': snapshot.context.offer
        ? { type: 'offer.start' }
        : undefined,
      'sign.start':
        machines.values(snapshot).guest !== undefined &&
        machines.signs(snapshot)
          ? { ...signature, type: 'sign.start' }
          : undefined,
    }
    const signed = snapshot.matches({ page: 'signing' })
      ? ([
          { output: undefined, type: 'xstate.done.actor.sign' },
          { error: new Error('Failed.'), type: 'xstate.error.actor.sign' },
        ] as never[])
      : []
    const started = snapshot.matches({ offer: 'starting' })
      ? ([
          { output: session, type: 'xstate.done.actor.start' },
          { error: new Error('Failed.'), type: 'xstate.error.actor.start' },
          {
            error: new Accounts.SupersededError(),
            type: 'xstate.error.actor.start',
          },
        ] as never[])
      : []
    return [
      ...Object.values(all).filter((event) => event !== undefined),
      ...signed,
      ...started,
    ]
  }

  test('reaches each state along its shortest paths, where the status agrees with the context', () => {
    const ends = [
      { challenge: false, guest: false, offer: false },
      { challenge: false, guest: false, offer: true },
      { challenge: false, guest: true, offer: false },
      { challenge: true, guest: false, offer: false },
      { challenge: true, guest: false, offer: true },
      { challenge: true, guest: true, offer: false },
    ].flatMap((input) =>
      getShortestPaths(traversed, {
        events,
        input,
        // The requests grow at each renewal, so the traversal reads only whether one arrived.
        serializeState: (snapshot) =>
          JSON.stringify([
            snapshot.value,
            snapshot.context.message !== undefined,
            snapshot.context.requests.length > 0,
          ]),
      }).map((path) => path.state),
    )

    expect(
      [...new Set(ends.map((state) => JSON.stringify(state.value)))]
        .sort()
        .map((value) => JSON.parse(value) as unknown),
    ).toMatchInlineSnapshot(`
      [
        {
          "offer": "failed",
          "page": "ready",
        },
        {
          "offer": "failed",
          "page": "waiting",
        },
        {
          "offer": "idle",
          "page": "ready",
        },
        {
          "offer": "idle",
          "page": "waiting",
        },
        {
          "offer": "none",
          "page": "ready",
        },
        {
          "offer": "none",
          "page": "signed",
        },
        {
          "offer": "none",
          "page": "signing",
        },
        {
          "offer": "none",
          "page": "waiting",
        },
        {
          "offer": "started",
          "page": "ready",
        },
        {
          "offer": "started",
          "page": "signed",
        },
        {
          "offer": "started",
          "page": "signing",
        },
        {
          "offer": "started",
          "page": "waiting",
        },
        {
          "offer": "starting",
          "page": "ready",
        },
        {
          "offer": "starting",
          "page": "waiting",
        },
        {
          "offer": "superseded",
          "page": "ready",
        },
        {
          "offer": "superseded",
          "page": "waiting",
        },
      ]
    `)
    expect(
      ends.every(
        (state) =>
          !state.matches({ offer: 'settling' }) &&
          !state.matches({ page: 'settling' }) &&
          machines.ready(state) ===
            (machines.select(state.context) === 'ready') &&
          state.matches({ offer: 'started' }) ===
            (state.context.session !== undefined) &&
          (state.matches({ offer: 'failed' }) ||
            state.matches({ offer: 'superseded' })) ===
            (state.context.failure !== undefined),
      ),
    ).toBe(true)
  })

  test('handles every event type in some state', () => {
    const handled = new Set<string>()
    const record = (actor: machines.approval.Actor) => {
      for (const event of [
        { message: 'm', type: 'challenge.resolve' },
        { type: 'guest.resolve', value: 'v' },
        { type: 'offer.start' },
        { ...signature, type: 'sign.start' },
      ] as const)
        if (actor.getSnapshot().can(event)) handled.add(event.type)
    }
    const actor = createActor(traversed, {
      input: { challenge: true, guest: true, offer: false },
    }).start()
    const offer = createActor(traversed, {
      input: { challenge: false, guest: false, offer: true },
    }).start()

    record(actor)
    record(offer)
    actor.send({ message: 'Sign in', type: 'challenge.resolve' })
    actor.send({ type: 'guest.resolve', value: 'first' })
    record(actor)
    actor.send({ ...signature, type: 'sign.start' })
    record(actor)

    expect([...handled].sort()).toMatchInlineSnapshot(`
      [
        "challenge.resolve",
        "guest.resolve",
        "offer.start",
        "sign.start",
      ]
    `)
  })

  test('waits for the first guest request, and holds each renewal in the URL', () => {
    const actor = createActor(machines.approval, {
      input: { challenge: false, guest: true, offer: false },
    }).start()
    const waiting = machines.ready(actor.getSnapshot())

    actor.send({ type: 'guest.resolve', value: 'first' })
    actor.send({ type: 'guest.resolve', value: 'second' })
    const snapshot = actor.getSnapshot()

    expect([
      waiting,
      snapshot.value,
      machines.values(snapshot),
      machines.issued(snapshot, { value: 'first' }),
      machines.issued(snapshot, { value: 'other' }),
      machines.guest(snapshot),
    ]).toMatchInlineSnapshot(`
      [
        false,
        {
          "offer": "none",
          "page": "ready",
        },
        {
          "guest": "second",
          "message": undefined,
        },
        true,
        false,
        {
          "type": "none",
        },
      ]
    `)
  })

  test("opens a guest offer's page at once, starts the guest session once at the user's selection, holds the first guest request, and signs one transaction", async () => {
    const starts: AbortSignal[] = []
    // A guest offer's URL waits for no guest request, so the input names none.
    const actor = createActor(
      machines.approval.provide({
        actors: {
          sign: fromPromise(() => Promise.resolve()),
          start: fromPromise((args) => {
            starts.push(args.signal)
            return Promise.resolve(session)
          }),
        },
      }),
      { input: { challenge: false, guest: false, offer: true } },
    ).start()
    const opened = machines.ready(actor.getSnapshot())
    const before = machines.guest(actor.getSnapshot())

    actor.send({ type: 'offer.start' })
    actor.send({ type: 'offer.start' })
    const started = await waitFor(actor, (snapshot) =>
      snapshot.matches({ offer: 'started' }),
    )
    actor.send({ type: 'offer.start' })
    actor.send({ type: 'guest.resolve', value: 'first' })
    const selected = actor.getSnapshot()
    actor.send({ ...signature, type: 'sign.start' })
    await waitFor(actor, (snapshot) => snapshot.matches({ page: 'signed' }))

    expect([
      opened,
      before,
      starts.length,
      machines.guest(started),
      machines.values(selected).guest,
      machines.issued(selected, { value: 'first' }),
      actor.getSnapshot().value,
      machines.signs(actor.getSnapshot()),
    ]).toMatchInlineSnapshot(`
      [
        true,
        {
          "type": "idle",
        },
        1,
        {
          "session": {
            "address": "0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326",
            "kind": "guest",
            "publicKey": "0x04",
            "revision": 1,
          },
          "type": "started",
        },
        "first",
        true,
        {
          "offer": "started",
          "page": "signed",
        },
        false,
      ]
    `)
  })

  test('starts the guest session again after a failed start, and holds a supersession', async () => {
    const results = [
      new Error('Failed.'),
      new Accounts.SupersededError(),
    ] as const
    const actor = createActor(
      machines.approval.provide({
        actors: {
          start: fromPromise<Session.GuestSession>(() =>
            Promise.reject(results[starts++]),
          ),
        },
      }),
      { input: { challenge: false, guest: false, offer: true } },
    ).start()
    let starts = 0

    actor.send({ type: 'offer.start' })
    const failed = machines.guest(
      await waitFor(actor, (snapshot) => snapshot.matches({ offer: 'failed' })),
    )
    actor.send({ type: 'offer.start' })
    const superseded = machines.guest(
      await waitFor(actor, (snapshot) =>
        snapshot.matches({ offer: 'superseded' }),
      ),
    )
    actor.send({ type: 'offer.start' })

    expect([
      failed.type,
      failed.type === 'failed' && failed.error === results[0],
      superseded.type,
      superseded.type === 'superseded' && superseded.error === results[1],
      starts,
      machines.guest(actor.getSnapshot()).type,
    ]).toMatchInlineSnapshot(`
      [
        "failed",
        true,
        "superseded",
        true,
        2,
        "superseded",
      ]
    `)
  })

  test("aborts the start of the guest session at the machine's end, and discards its result", async () => {
    const signals: AbortSignal[] = []
    let resolve: ((value: Session.GuestSession) => void) | undefined
    const actor = createActor(
      machines.approval.provide({
        actors: {
          start: fromPromise((args) => {
            signals.push(args.signal)
            return new Promise<Session.GuestSession>((settle) => {
              resolve = settle
            })
          }),
        },
      }),
      { input: { challenge: false, guest: false, offer: true } },
    ).start()
    actor.send({ type: 'offer.start' })

    actor.stop()
    resolve?.(session)
    await Promise.resolve()

    expect([
      signals.map((signal) => signal.aborted),
      machines.guest(actor.getSnapshot()).type,
      actor.getSnapshot().context.session,
    ]).toMatchInlineSnapshot(`
      [
        [
          true,
        ],
        "starting",
        undefined,
      ]
    `)
  })

  test('signs one transaction for each payment, and another after a failed signature', async () => {
    const inputs: unknown[] = []
    const results = [Promise.reject(new Error('Failed.')), Promise.resolve()]
    results[0]!.catch(() => {})
    const actor = createActor(
      machines.approval.provide({
        actors: {
          sign: fromPromise((args) => {
            inputs.push(args.input.transaction)
            return results[inputs.length - 1]!
          }),
        },
      }),
      { input: { challenge: false, guest: true, offer: false } },
    ).start()
    actor.send({ type: 'guest.resolve', value: 'first' })

    actor.send({ ...signature, transaction: '0x01', type: 'sign.start' })
    const concurrent = machines.signs(actor.getSnapshot())
    await waitFor(actor, (snapshot) => snapshot.matches({ page: 'ready' }))
    const retry = machines.signs(actor.getSnapshot())
    actor.send({ ...signature, transaction: '0x02', type: 'sign.start' })
    await waitFor(actor, (snapshot) => snapshot.matches({ page: 'signed' }))
    const after = machines.signs(actor.getSnapshot())

    expect([inputs, concurrent, retry, actor.getSnapshot().value, after])
      .toMatchInlineSnapshot(`
        [
          [
            "0x01",
            "0x02",
          ],
          false,
          true,
          {
            "offer": "none",
            "page": "signed",
          },
          false,
        ]
      `)
  })

  test("aborts the signature at the machine's end, so its runner posts no signature", async () => {
    const signals: AbortSignal[] = []
    let resolve: (() => void) | undefined
    const actor = createActor(
      machines.approval.provide({
        actors: {
          sign: fromPromise((args) => {
            signals.push(args.signal)
            return new Promise<void>((settle) => {
              resolve = settle
            })
          }),
        },
      }),
      { input: { challenge: false, guest: true, offer: false } },
    ).start()
    actor.send({ type: 'guest.resolve', value: 'first' })
    actor.send({ ...signature, type: 'sign.start' })

    actor.stop()
    resolve?.()
    await Promise.resolve()

    expect([signals.map((signal) => signal.aborted), actor.getSnapshot().value])
      .toMatchInlineSnapshot(`
      [
        [
          true,
        ],
        {
          "offer": "none",
          "page": "signing",
        },
      ]
    `)
  })
})

describe('machines.payer', () => {
  // The guest account signed a transfer in each row. Only the return URL names the account that paid.
  test.for([
    [
      'a failed start of the guest session, then a sign-in that pays',
      '0x000000000000000000000000000000000000dead',
      '0x000000000000000000000000000000000000dEaD',
    ],
    [
      "a guest's signed transfer that never landed, then a sign-in that pays",
      '0x000000000000000000000000000000000000dead',
      '0x000000000000000000000000000000000000dEaD',
    ],
    [
      "the guest's transfer that landed",
      '0x1f9090aae28b8a3dceadf281b0f12828e676c326',
      '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326',
    ],
    ['a return without `account`', undefined, undefined],
    ['a malformed `account`', '0x1234', undefined],
  ] as const)('returns the payer of %s', ([, account, expected]) => {
    expect(machines.payer({ account })).toBe(expected)
  })

  const held = '0x1f9090aaE28b8a3dCeaDf281B0F12828e676c326'

  test.for([
    ['a return URL without `account`', undefined, held],
    ['a return URL that names the guest account', held.toLowerCase(), held],
    [
      'a return URL that names another account',
      '0x000000000000000000000000000000000000dead',
      undefined,
    ],
  ] as const)(
    'returns the payer of a held guest session with %s',
    ([, account, expected]) => {
      expect(machines.payer({ account, held })).toBe(expected)
    },
  )
})

describe('machines.select', () => {
  test.for([
    [
      { challenge: false, guest: false, message: undefined, requests: [] },
      'ready',
    ],
    [
      { challenge: true, guest: false, message: undefined, requests: [] },
      'waiting',
    ],
    [{ challenge: true, guest: false, message: 'm', requests: [] }, 'ready'],
    [
      { challenge: false, guest: true, message: undefined, requests: [] },
      'waiting',
    ],
    [
      { challenge: false, guest: true, message: undefined, requests: ['r'] },
      'ready',
    ],
    [
      { challenge: true, guest: true, message: undefined, requests: ['r'] },
      'waiting',
    ],
  ] as const)('returns %o as %s', ([context, status]) => {
    expect(
      machines.select({
        ...context,
        failure: undefined,
        offer: false,
        session: undefined,
      }),
    ).toBe(status)
  })
})

/**
 * Runs `read` against success responses of a proxy at `url`, whose JSON is none of Tempo ID's.
 * Returns each error that it throws, by the body of its response.
 */
async function malformed(read: (auth: Accounts.Config) => Promise<unknown>) {
  const errors: Record<string, unknown> = {}
  for (const body of ['{}', 'null', '"ok"']) {
    const auth = Accounts.from({
      clientId: 'client_test',
      fetch: () => Promise.resolve(new Response(body)),
      url: 'http://127.0.0.1:9',
    })
    const error = await read(auth).catch((error: unknown) => error)
    errors[body] =
      error instanceof Accounts.RequestError
        ? { code: error.code, error, status: error.status }
        : error
  }
  return errors
}

function recording() {
  const requests: string[] = []
  const fetch: typeof globalThis.fetch = (input, init) => {
    requests.push(
      `${new URL(String(input)).pathname} redirect=${init?.redirect ?? 'follow'}`,
    )
    return globalThis.fetch(input, init)
  }
  const auth = Accounts.from({
    clientId: 'client_test',
    fetch,
    url: 'http://127.0.0.1:9',
  })
  return { auth, requests }
}

/** Returns the assertion of a passkey, whose signature nothing checks. */
function credential() {
  return {
    getClientExtensionResults: () => ({}),
    id: 'AQID',
    rawId: new Uint8Array([1, 2, 3]).buffer,
    response: {
      authenticatorData: new Uint8Array(37).buffer,
      clientDataJSON: new Uint8Array(2).buffer,
      // The smallest DER signature, of `r` and `s` 1.
      signature: new Uint8Array([48, 6, 2, 1, 1, 2, 1, 1]).buffer,
      userHandle: null,
    },
    type: 'public-key',
  } as unknown as PublicKeyCredential
}
