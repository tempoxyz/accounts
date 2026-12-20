/**
 * Runs the machine of an instance's dialog on its own, with no frame: the sign-in that holds the
 * dialog, the replacement that the next one emits, the frame that a sign-in takes or keeps, and
 * `ending`'s decision for each case. The `test/e2e/web-dialog.e2e.ts` of `tempoxyz/id` runs the same
 * machine through its web playground.
 * @module
 */
import type * as Sheet from '../internal/Sheet.js'
import { P256 } from 'ox'
import { Account } from 'viem/tempo'
import { createActor } from 'xstate'
import { describe, expect, test } from 'vite-plus/test'
import { getShortestPaths } from 'xstate/graph'
import * as Accounts from '../Accounts.js'
import { machines, signIn } from './dialog.js'

describe('signIn', () => {
  test('refuses `claim` beside `challenge`, also a function that the request reads later, before any request', async () => {
    const auth = Accounts.from({
      chain: 42431,
      clientId: 'https://app.example.com',
      url: 'http://127.0.0.1:9',
    })
    const claim = Account.fromP256(P256.randomPrivateKey())
    const refusal = (error: Accounts.RequestError) => error.reason ?? error.name

    const refusals = await Promise.all([
      signIn(auth, { challenge: 'Sign in', claim }).catch(refusal),
      signIn(auth, {
        challenge: () => Promise.resolve('Sign in'),
        claim,
      }).catch(refusal),
      signIn(auth, { claim }).catch(refusal),
    ])

    expect(refusals).toMatchInlineSnapshot(`
      [
        "invalid_claim",
        "invalid_claim",
        "Actions.dialog.PageRequiredError",
      ]
    `)
  })
})

describe('machines.dialog', () => {
  describe('machine', () => {
    test('reaches each pair of states along its shortest paths, and holds an entry only while preloaded', () => {
      const paths = getShortestPaths(machines.dialog, {
        events: (snapshot) => [
          ...(machines.running(snapshot)
            ? [
                {
                  call: snapshot.context.call ?? 0,
                  type: 'authorize' as const,
                },
              ]
            : []),
          ...(snapshot.matches({ frame: 'empty' }) &&
          !machines.running(snapshot)
            ? [{ options: {}, type: 'defer' as const }]
            : []),
          ...(snapshot.matches({ frame: 'deferred' })
            ? [{ options: {}, type: 'visible' as const }]
            : []),
          { type: 'discard' as const },
          { call: snapshot.context.call ?? 0, type: 'dismiss' as const },
          { entry: entry('a'), type: 'preload' as const },
          ...(machines.running(snapshot)
            ? [{ options: { redirectUri: 'q' }, type: 'queue' as const }]
            : []),
          { type: 'replace' as const },
          { type: 'start' as const },
          { failed: false, fits: true, type: 'take' as const },
          { failed: false, fits: false, type: 'take' as const },
          { failed: true, fits: true, type: 'take' as const },
          { failed: true, fits: false, type: 'take' as const },
          {
            call: snapshot.context.call ?? 0,
            kept: undefined,
            type: 'end' as const,
          },
          {
            call: snapshot.context.call ?? 0,
            kept: entry('b'),
            type: 'end' as const,
          },
        ],
        // The token grows at each start, so the traversal reads only whether a sign-in holds the dialog.
        serializeState: (snapshot) =>
          JSON.stringify([
            snapshot.value,
            snapshot.context.entry?.redirectUri,
            snapshot.context.queued?.redirectUri,
            snapshot.context.reloaded,
          ]),
      })

      const ends = paths.map((path) => path.state)

      expect(
        [...new Set(ends.map((state) => JSON.stringify(state.value)))].sort(),
      ).toMatchInlineSnapshot(`
        [
          "{"call":"idle","frame":"deferred"}",
          "{"call":"idle","frame":"empty"}",
          "{"call":"idle","frame":"preloaded"}",
          "{"call":{"running":"authorized"},"frame":"deferred"}",
          "{"call":{"running":"authorized"},"frame":"empty"}",
          "{"call":{"running":"authorized"},"frame":"preloaded"}",
          "{"call":{"running":"pending"},"frame":"deferred"}",
          "{"call":{"running":"pending"},"frame":"empty"}",
          "{"call":{"running":"pending"},"frame":"preloaded"}",
        ]
      `)
      expect(
        ends.every(
          (state) =>
            state.matches({ frame: 'preloaded' }) ===
            (state.context.entry !== undefined),
        ),
      ).toBe(true)
      expect(
        ends.every(
          (state) =>
            state.context.queued === undefined ||
            state.matches({ call: 'running' }),
        ),
      ).toBe(true)
    })

    test('resumes only a visibility wait that no later preload discarded', () => {
      const actor = createActor(machines.dialog).start()
      const resumed: string[] = []
      actor.on('resume', (event) =>
        resumed.push(event.options.redirectUri ?? ''),
      )
      const options = { redirectUri: 'a' }

      actor.send({ options, type: 'defer' })
      actor.send({ type: 'discard' })
      actor.send({ options, type: 'visible' })
      expect(resumed).toEqual([])

      actor.send({ options, type: 'defer' })
      actor.send({ options, type: 'visible' })
      expect(resumed).toEqual(['a'])
      expect(actor.getSnapshot().value).toEqual({
        call: 'idle',
        frame: 'empty',
      })
    })

    test('keeps an owned frame while its preload waits for visibility', () => {
      const actor = createActor(machines.dialog).start()
      actor.send({ options: {}, type: 'defer' })
      actor.send({ type: 'start' })

      const { keep } = machines.ending(actor.getSnapshot(), {
        call: 1,
        framed: true,
        visible: true,
      })
      actor.send({
        call: 1,
        kept: keep ? entry('kept') : undefined,
        type: 'end',
      })

      expect(machines.entry(actor.getSnapshot())?.redirectUri).toBe('kept')
    })

    test('resumes the latest queued preload when the prompt that owns it closes', () => {
      const actor = createActor(machines.dialog).start()
      actor.send({ options: {}, type: 'defer' })
      actor.send({ type: 'start' })
      actor.send({ options: { redirectUri: 'a' }, type: 'queue' })
      actor.send({ options: { redirectUri: 'b' }, type: 'queue' })

      const resumed: string[] = []
      actor.on('dismissed', (event) => {
        if (event.queued && !machines.running(actor.getSnapshot()))
          resumed.push(event.queued.redirectUri ?? '')
      })
      actor.send({ call: 0, type: 'dismiss' })
      expect(resumed).toEqual([])
      actor.send({ call: 1, type: 'dismiss' })

      expect(resumed).toEqual(['b'])
      expect(machines.running(actor.getSnapshot())).toBe(false)
    })

    test('holds a preload that the page asks for during a sign-in, and drops it when the sign-in ends', () => {
      const actor = createActor(machines.dialog).start()
      actor.send({ type: 'replace' })
      actor.send({ type: 'start' })

      actor.send({ options: { redirectUri: 'a' }, type: 'queue' })
      const kept = machines.ending(actor.getSnapshot(), {
        call: 1,
        framed: true,
        visible: true,
      })
      const replaced = machines.ending(actor.getSnapshot(), {
        call: 0,
        framed: true,
        visible: true,
      })
      actor.send({ call: 1, kept: entry('kept'), type: 'end' })

      expect(kept).toMatchInlineSnapshot(`
        {
          "keep": true,
          "owned": true,
          "preloads": true,
          "queued": {
            "redirectUri": "a",
          },
        }
      `)
      expect(replaced).toMatchInlineSnapshot(`
        {
          "keep": false,
          "owned": false,
          "preloads": false,
          "queued": undefined,
        }
      `)
      expect(actor.getSnapshot().context.queued).toBeUndefined()
      expect(actor.getSnapshot().value).toEqual({
        call: 'idle',
        frame: 'preloaded',
      })
    })

    test('emits replaced for the sign-in that holds the dialog, and ends only the latest sign-in', () => {
      const replaced: number[] = []
      const actor = createActor(machines.dialog).start()
      actor.on('replaced', (event) => replaced.push(event.call))

      actor.send({ type: 'replace' })
      actor.send({ type: 'start' })
      actor.send({ type: 'replace' })
      actor.send({ type: 'start' })
      const ended = machines.ending(actor.getSnapshot(), {
        call: 1,
        framed: true,
        visible: true,
      })
      actor.send({ call: 1, kept: undefined, type: 'end' })
      const running = actor.getSnapshot().context.call
      actor.send({ call: 2, kept: undefined, type: 'end' })

      expect(replaced).toEqual([1])
      expect(ended).toEqual({ keep: false, owned: false, preloads: false })
      expect(running).toBe(2)
      expect(actor.getSnapshot().value).toEqual({
        call: 'idle',
        frame: 'empty',
      })
    })

    test('keeps the replaced sign-in as the holder when the replacing one never starts, such as when the browser blocks its popup', () => {
      const actor = createActor(machines.dialog).start()
      actor.send({ type: 'replace' })
      actor.send({ type: 'start' })

      actor.send({ type: 'replace' })

      expect(
        machines.ending(actor.getSnapshot(), {
          call: 1,
          framed: true,
          visible: true,
        }),
      ).toEqual({ keep: true, owned: true, preloads: true })
    })

    test('closes the preloaded frame that a sign-in does not show, and at a discard or a new preload', () => {
      const closed: (string | undefined)[] = []
      const actor = createActor(
        machines.dialog.provide({
          actions: {
            close: ({ context }) => closed.push(context.entry?.redirectUri),
          },
        }),
      ).start()

      actor.send({ entry: entry('a'), type: 'preload' })
      actor.send({ entry: entry('b'), type: 'preload' })
      actor.send({ failed: false, fits: false, type: 'take' })
      actor.send({ entry: entry('c'), type: 'preload' })
      actor.send({ failed: false, fits: true, type: 'take' })
      actor.send({ entry: entry('d'), type: 'preload' })
      actor.send({ type: 'discard' })

      expect(closed).toEqual(['a', 'b', 'd'])
      expect(machines.entry(actor.getSnapshot())).toBeUndefined()
    })

    test('holds the frame that the latest sign-in kept, and keeps none while another preload holds the place', () => {
      const actor = createActor(machines.dialog).start()
      actor.send({ type: 'replace' })
      actor.send({ type: 'start' })
      actor.send({ entry: entry('preload'), type: 'preload' })

      const during = machines.ending(actor.getSnapshot(), {
        call: 1,
        framed: true,
        visible: true,
      })
      actor.send({ type: 'discard' })
      const after = machines.ending(actor.getSnapshot(), {
        call: 1,
        framed: true,
        visible: true,
      })
      actor.send({ call: 1, kept: entry('kept'), type: 'end' })

      expect(during).toEqual({ keep: false, owned: true, preloads: true })
      expect(after).toEqual({ keep: true, owned: true, preloads: true })
      expect(machines.entry(actor.getSnapshot())?.redirectUri).toBe('kept')
      expect(actor.getSnapshot().value).toEqual({
        call: 'idle',
        frame: 'preloaded',
      })
    })
    test('replaces the first frame that failed to load, and shows each later failed frame', () => {
      const closed: (string | undefined)[] = []
      const taken: boolean[] = []
      const actor = createActor(
        machines.dialog.provide({
          actions: {
            close: ({ context }) => closed.push(context.entry?.redirectUri),
          },
        }),
      ).start()
      actor.on('taken', (event) => taken.push(event.reuse))

      actor.send({ entry: entry('a'), type: 'preload' })
      actor.send({ failed: true, fits: true, type: 'take' })
      const reloaded = machines.reloaded(actor.getSnapshot())
      actor.send({ entry: entry('b'), type: 'preload' })
      actor.send({ failed: true, fits: true, type: 'take' })
      actor.send({ entry: entry('c'), type: 'preload' })
      actor.send({ failed: true, fits: false, type: 'take' })

      expect(reloaded).toMatchInlineSnapshot(`true`)
      expect(closed).toMatchInlineSnapshot(`
        [
          "a",
          "c",
        ]
      `)
      expect(taken).toMatchInlineSnapshot(`
        [
          false,
          true,
          false,
        ]
      `)
    })
    test('keeps the replacement of a failed frame for a sign-in that would show it', () => {
      const closed: (string | undefined)[] = []
      const taken: boolean[] = []
      const actor = createActor(
        machines.dialog.provide({
          actions: {
            close: ({ context }) => closed.push(context.entry?.redirectUri),
          },
        }),
      ).start()
      actor.on('taken', (event) => taken.push(event.reuse))

      actor.send({ entry: entry('a'), type: 'preload' })
      actor.send({ failed: true, fits: false, type: 'take' })
      const after = machines.reloaded(actor.getSnapshot())
      actor.send({ entry: entry('b'), type: 'preload' })
      actor.send({ failed: true, fits: true, type: 'take' })

      expect(after).toMatchInlineSnapshot(`false`)
      expect(machines.reloaded(actor.getSnapshot())).toMatchInlineSnapshot(
        `true`,
      )
      expect(closed).toMatchInlineSnapshot(`
        [
          "a",
          "b",
        ]
      `)
      expect(taken).toMatchInlineSnapshot(`
        [
          false,
          false,
        ]
      `)
    })
  })

  describe('ending', () => {
    const rows = [
      {
        authorize: undefined,
        call: 1,
        expected: { keep: true, owned: true, preloads: true },
        framed: true,
        name: 'keeps the frame of the latest sign-in',
        visible: true,
      },
      {
        authorize: undefined,
        call: 1,
        expected: { keep: false, owned: true, preloads: true },
        framed: false,
        name: 'keeps no frame of a sign-in in a popup, and preloads one for the next sign-in',
        visible: true,
      },
      {
        authorize: 1,
        call: 1,
        expected: { keep: false, owned: true, preloads: false },
        framed: false,
        name: 'preloads no frame after a sign-in in a popup that set a session of the instance',
        visible: true,
      },
      {
        authorize: 1,
        call: 1,
        expected: { keep: true, owned: true, preloads: false },
        framed: true,
        name: 'keeps the frame of a sign-in that set a session of the instance, and preloads no other',
        visible: true,
      },
      {
        authorize: 1,
        call: 1,
        expected: { keep: false, owned: true, preloads: true },
        framed: false,
        name: 'preloads a frame after a sign-in that set a session of the instance in a browser without IntersectionObserver v2',
        visible: false,
      },
      {
        authorize: 0,
        call: 1,
        expected: { keep: false, owned: true, preloads: true },
        framed: false,
        name: 'preloads a frame after a sign-in in a popup, when only a replaced sign-in set a session',
        visible: true,
      },
      {
        authorize: undefined,
        call: 0,
        expected: { keep: false, owned: false, preloads: false },
        framed: true,
        name: 'keeps no frame of a replaced sign-in',
        visible: true,
      },
    ] as const

    for (const row of rows)
      test(row.name, () => {
        const actor = createActor(machines.dialog).start()
        actor.send({ type: 'start' })
        if (row.authorize !== undefined)
          actor.send({ call: row.authorize, type: 'authorize' })

        const result = machines.ending(actor.getSnapshot(), {
          call: row.call,
          framed: row.framed,
          visible: row.visible,
        })

        expect(result).toEqual(row.expected)
      })
  })

  describe('prompts', () => {
    const openWindow = {} as Window
    const rows = [
      {
        expected: true,
        name: 'offers Continue for an implicit popup fallback after activation expires with no reservation',
        options: {
          activated: false,
          mode: 'popup' as const,
          requested: undefined,
          reserved: undefined,
          retried: false,
        },
      },
      {
        expected: false,
        name: 'uses an already-opened reserved popup even after activation expires',
        options: {
          activated: false,
          mode: 'popup' as const,
          requested: undefined,
          reserved: { popup: openWindow },
          retried: false,
        },
      },
      {
        expected: false,
        name: 'does not offer Continue for an explicit popup request with no reservation',
        options: {
          activated: false,
          mode: 'popup' as const,
          requested: 'popup' as const,
          reserved: undefined,
          retried: false,
        },
      },
      {
        expected: true,
        name: 'offers Continue for a retried explicit popup request after activation expires',
        options: {
          activated: false,
          mode: 'popup' as const,
          requested: 'popup' as const,
          reserved: undefined,
          retried: true,
        },
      },
      {
        expected: false,
        name: 'does not offer Continue when activation is still active with no reservation',
        options: {
          activated: true,
          mode: 'popup' as const,
          requested: undefined,
          reserved: undefined,
          retried: false,
        },
      },
      {
        expected: false,
        name: 'does not offer Continue when the resolved mode is iframe',
        options: {
          activated: false,
          mode: 'iframe' as const,
          requested: undefined,
          reserved: undefined,
          retried: false,
        },
      },
    ] as const

    for (const row of rows)
      test(row.name, () => {
        expect(machines.prompts(row.options)).toBe(row.expected)
      })
  })

  /** Returns a preloaded frame of `redirectUri`, whose sheet the machine never calls. */
  function entry(redirectUri: string): machines.dialog.Entry {
    const sheet = {} as Sheet.create.ReturnType
    return { options: {}, redirectUri, sheet }
  }
})
