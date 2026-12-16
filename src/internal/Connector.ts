/**
 * The internals that a wagmi connector over an instance reads, such as `tempoId` of `wagmi/tempo`:
 * the state machines of its `connect` and `disconnect` calls, and the reads of the instance's
 * session, store, and sign-in. A connector loads them with `await import('accounts/internal')`,
 * so an app without `accounts` never loads `xstate`.
 *
 * @example
 * ```ts
 * const { Connector } = await import('accounts/internal')
 *
 * const { connects, disconnects } = Connector.start()
 * const instance = Connector.create({ chain: 'testnet' })
 * ```
 * @module
 */
import { TransactionRequest } from 'ox/tempo'
import {
  type ActorRefFrom,
  assertEvent,
  assign,
  createActor,
  type SnapshotFrom,
  setup,
  waitFor,
} from 'xstate'
import type * as Accounts from '../Accounts.js'
import * as AccessKeyMeta from './AccessKeyMeta.js'
import * as Api from './Api.js'
import * as Callback from './Callback.js'
import * as ClientId from './ClientId.js'
import * as DefaultAccounts from './DefaultAccounts.js'
import * as DefaultDialog from './DefaultDialog.js'
import * as DefaultStore from './DefaultStore.js'
import * as GuestKey from './GuestKey.js'
import * as InternalSession from './Session.js'
import * as Signer from './Signer.js'
import type * as SignIn from './SignIn.js'
import {
  pluginOptions as viemPluginOptions,
  settings as viemSettings,
} from '../plugins/viem.js'

/** The access key option of a sign-in: its permissions, a function that returns them, or `false`. */
export type AccessKeyOption = SignIn.AccessKeyOption

/** A rotation of a refresh token that the store records. */
export type Rotation = InternalSession.Rotation

/**
 * The key of a `viem` plugin that holds the options it was created with, so a connector that adds
 * its own `viem` plugin takes the app's options.
 */
export const pluginOptions: typeof viemPluginOptions = viemPluginOptions

/** The key of a Viem client of the instance that holds its settings, such as `account`. */
export const settings: typeof viemSettings = viemSettings

/** The IDs of the plugins that sign in through Tempo ID's dialog, so an instance with one holds no default `dialog`. */
export const signInIds: ReadonlySet<string> = DefaultDialog.signInIds

/** Returns whether `accessKey` holds its key material, so it signs without another sign-in. */
export function accessKeyHeld(
  accessKey: Parameters<typeof AccessKeyMeta.held>[0],
): boolean {
  return AccessKeyMeta.held(accessKey)
}

/**
 * Throws `Accounts.RequestError` when the DPoP key of `accessToken` is not the instance's own, so a
 * connector never sends a token that another context bound.
 */
export function checkBound(
  config: Accounts.Config,
  options: { accessToken: string },
): void {
  Api.checkBound(config, options)
}

/**
 * Creates the instance of a connector, with the `dialog`, `funding`, and `mpp` plugins of the root
 * entry's `Accounts.create`.
 */
export function create(
  options: Parameters<typeof DefaultAccounts.create>[0],
): ReturnType<typeof DefaultAccounts.create> {
  return DefaultAccounts.create(options)
}

/** Returns whether `error` is the user's denial at Tempo ID. */
export function denied(error: unknown): boolean {
  return Callback.denied(error)
}

/**
 * Returns the Tempo transaction request of a JSON-RPC transaction request, such as the parameter of
 * `eth_sendTransaction`, with its quantities as `bigint`s.
 */
export function fromRpc(
  request: TransactionRequest.Rpc,
): TransactionRequest.TransactionRequest {
  return TransactionRequest.fromRpc(request)
}

/** Returns the account of a guest session, whose key pair the store holds. */
export function guestAccount(
  config: Parameters<typeof GuestKey.account>[0],
  options: Parameters<typeof GuestKey.account>[1],
): ReturnType<typeof GuestKey.account> {
  return GuestKey.account(config, options)
}

/** Returns the URL of the page, or `undefined` outside a page, such as in a worker or a server render. */
export function page(): string | undefined {
  return Api.page()
}

/** Returns the store of `store`: itself, or IndexedDB in a page when it is `undefined`. */
export function store(
  store: Parameters<typeof DefaultStore.get>[0],
): ReturnType<typeof DefaultStore.get> {
  return DefaultStore.get(store)
}

/**
 * Starts an actor of each connector machine: `connects` for the `connect` calls, and `disconnects`
 * for the `disconnect` calls and wagmi's connection.
 */
export function start(): start.ReturnType {
  return {
    connects: createActor(machines.connect).start(),
    disconnects: createActor(machines.disconnect).start(),
  }
}

export declare namespace start {
  type ReturnType = {
    /** The actor of the connector's `connect` calls. */
    connects: machines.connect.Actor
    /** The actor of the connector's `disconnect` calls and wagmi's connection. */
    disconnects: machines.disconnect.Actor
  }
}

/** Returns whether a session machine's snapshot holds a session that another context saved. */
export function sessionAdopted(
  snapshot: InternalSession.machines.session.Snapshot,
): boolean {
  return InternalSession.machines.adopted(snapshot)
}

/** Returns whether a session machine's snapshot holds a session whose access keys expired. */
export function sessionExpired(
  snapshot: InternalSession.machines.session.Snapshot,
): boolean {
  return InternalSession.machines.expired(snapshot)
}

/** Returns whether the store's rotations can lack a rotation of a refresh token read at `since`. */
export function sessionLacks(
  options: InternalSession.machines.lacks.Options,
): boolean {
  return InternalSession.machines.lacks(options)
}

/** Returns whether a session machine's snapshot holds the store's first load. */
export function sessionLoaded(
  snapshot: InternalSession.machines.session.Snapshot,
): boolean {
  return InternalSession.machines.loaded(snapshot)
}

/** Returns how many sign-ins a session machine's snapshot counts. */
export function sessionSignIns(
  snapshot: InternalSession.machines.session.Snapshot,
): number {
  return InternalSession.machines.signIns(snapshot)
}

/**
 * Resolves once a session actor settles in `signedIn` or `signedOut`, at once for a settled
 * snapshot.
 */
export async function settled(
  actor: InternalSession.machines.session.Actor,
): Promise<void> {
  await waitFor(
    actor,
    (snapshot) => snapshot.matches('signedIn') || snapshot.matches('signedOut'),
  )
}

/** Returns the signer of `session` on `options.chainId`: its access key, or its owner as a fallback. */
export function signer(
  config: Parameters<typeof Signer.fromSession>[0],
  session: Parameters<typeof Signer.fromSession>[1],
  options: Parameters<typeof Signer.fromSession>[2],
): ReturnType<typeof Signer.fromSession> {
  return Signer.fromSession(config, session, options)
}

/** Returns whether `clientId` is a third-party app's: an origin, an `app_` ID, or a CLI's. */
export function thirdParty(clientId: string): boolean {
  return ClientId.thirdParty(clientId)
}

/** Returns whether the DPoP key of `accessToken` is not the instance's own. */
export function unbound(
  config: Accounts.Config,
  options: { accessToken: string },
): boolean {
  return Api.unbound(config, options)
}

/** The state machines of a wagmi connector over an instance, which the connector runs. */
export namespace machines {
  /**
   * The machine of a connector's `connect` calls. A call with `chainId` switches the chain before
   * the sign-in, and a failure of it in `switched` selects the earlier chain again. The start of
   * another switch, a change to another chain, a change of the session, or a later call ends
   * `switched` for the call.
   *
   * | State      | A failed `connect` of the latest call     |
   * | ---------- | ---------------------------------------- |
   * | `idle`     | Keeps the chain                          |
   * | `switched` | Selects the chain before the call again  |
   */
  export const connect = setup({
    actions: {
      /** Applies the earliest outstanding switch of the calls. */
      apply: assign((args) => ({ pending: args.context.pending.slice(1) })),
      /** Ends the call's switch. */
      clear: assign({ chainId: undefined, pending: [] }),
      /** Starts a later call's switch, and keeps the chain before the earliest call that switched. */
      follow: assign((args) => {
        assertEvent(args.event, 'connect.start')
        return {
          attempt: args.context.attempt + 1,
          // A switch to the chain of the switch before it changes nothing, so the instance
          // emits no change for it.
          pending:
            args.event.target === undefined ||
            args.event.target === args.context.pending.at(-1)
              ? args.context.pending
              : [...args.context.pending, args.event.target],
        }
      }),
      /** Starts a call, with its switch or without one. */
      start: assign((args) => {
        assertEvent(args.event, 'connect.start')
        return {
          attempt: args.context.attempt + 1,
          chainId: args.event.chainId,
          pending: args.event.target === undefined ? [] : [args.event.target],
        }
      }),
    },
    guards: {
      /** Whether the call that starts switched the chain. */
      switches: (args) => {
        assertEvent(args.event, 'connect.start')
        return args.event.target !== undefined
      },
      /** Whether the call that ends is the latest one. */
      latest: (args) => {
        assertEvent(args.event, 'connect.end')
        return args.event.attempt === args.context.attempt
      },
      /** Whether the chain changed to the chain of the earliest outstanding switch of the calls. */
      own: (args) => {
        assertEvent(args.event, 'chain.change')
        return args.event.chainId === args.context.pending[0]
      },
    },
    types: {
      context: {} as connect.Context,
      events: {} as connect.Event,
    },
  }).createMachine({
    context: { attempt: 0, chainId: undefined, pending: [] },
    id: 'connect',
    initial: 'idle',
    states: {
      idle: {
        on: {
          'connect.start': [
            { actions: 'start', guard: 'switches', target: 'switched' },
            { actions: 'start' },
          ],
        },
      },
      switched: {
        on: {
          'chain.change': [
            { actions: 'apply', guard: 'own' },
            { actions: 'clear', target: 'idle' },
          ],
          'chain.switch': { actions: 'clear', target: 'idle' },
          'connect.end': { actions: 'clear', guard: 'latest', target: 'idle' },
          'connect.start': [
            { actions: 'follow', guard: 'switches', target: 'switched' },
            { actions: 'start', target: 'idle' },
          ],
          'session.change': { actions: 'clear', target: 'idle' },
        },
      },
    },
  })

  export declare namespace connect {
    /** The machine's context. */
    type Context = {
      /** The number of the latest call, which counts each call. */
      attempt: number
      /** The chain before the earliest of the overlapping calls that switched. Absent in `idle`. */
      chainId: number | undefined
      /**
       * The chains of the switches of the overlapping calls that are not applied yet, in order.
       * Switches apply in order, so a change to the first one is a call's own. Any other change,
       * such as a switch of the instance, ends `switched`. Empty in `idle`.
       */
      pending: readonly number[]
    }

    /** An event of a connector. */
    type Event =
      | {
          /** The chain of the instance. */
          chainId: number
          /** The instance's chain changed. */
          type: 'chain.change'
        }
      | {
          /** A switch of the connector started, before the instance selects its chain. */
          type: 'chain.switch'
        }
      | {
          /** The number of the call, from `attempt` after its `connect.start`. */
          attempt: number
          /** A call settled. */
          type: 'connect.end'
        }
      | {
          /** The chain before the call. Absent for a call that switched no chain. */
          chainId: number | undefined
          /** The chain that the call selected. Absent for a call that switched no chain. */
          target: number | undefined
          /** A call started its sign-in, after its switch. */
          type: 'connect.start'
        }
      | {
          /** The instance's session changed. */
          type: 'session.change'
        }

    /** A running machine. */
    type Actor = ActorRefFrom<typeof connect>

    /** A snapshot of the machine. */
    type Snapshot = SnapshotFrom<typeof connect>
  }

  /** Returns the chain that a failed call of `attempt` selects again, or `undefined` to keep the chain. */
  export function earlier(snapshot: connect.Snapshot, attempt: number) {
    if (!snapshot.matches('switched') || snapshot.context.attempt !== attempt)
      return undefined
    return snapshot.context.chainId
  }

  /** Returns the state of `context`: `switched` while it holds the call's chains. */
  export function select(context: connect.Context) {
    return context.chainId === undefined ? 'idle' : 'switched'
  }

  /**
   * The machine of a connector's `disconnect` calls, and of wagmi's connection of the connector in
   * this context. `connected` holds while wagmi holds the connection here, from a `connect`, a
   * `reconnect`, or a sign-in of the instance. The session's subscriber ends wagmi's connection at an
   * empty session only outside a sign-out. In `signingOut` and `clearing`, `disconnect` ends it once
   * its sign-out settles. A failed sign-out from `signingOut` leaves wagmi connected in `held`, so
   * wagmi's next `disconnect` revokes the refresh token. An addressed session moves `held` back to
   * `connected`, and a sign-out or an unaddressed session moves it to `idle`. A failed sign-out from
   * `clearing` returns to `idle`, since wagmi held no connection. At the expiry of the session's
   * access keys, `expired` ends wagmi's connection once. The read that empties the expired session,
   * a failed renewal, or another end of the session outside `disconnect` moves it to `lapsed`. In
   * both states, the next session connects wagmi again, since this connector held wagmi's connection
   * here. Another change of the session ends them.
   *
   * | State        | wagmi's connection                                            | Tag                   |
   * | ------------ | ------------------------------------------------------------- | --------------------- |
   * | `idle`       | Holds no connection of this connector                         |                       |
   * | `connected`  | Follows the instance's session                                |                       |
   * | `clearing`   | Holds no connection while `disconnect` signs out              | `signingOut`          |
   * | `settled`    | Ended by a successful call while another sign-out is pending  | `signingOut`          |
   * | `signingOut` | Holds the account of the session that the sign-out ended      | `signingOut`, `stale` |
   * | `held`       | Holds the account of the session that a failed sign-out ended | `stale`               |
   * | `expired`    | Ended at the expiry of the session's access keys              | `resumable`           |
   * | `lapsed`     | Ended with the session, outside `disconnect`                  | `resumable`           |
   */
  export const disconnect = setup({
    actions: {
      /** Counts a sign-out that settled. */
      finish: assign((args) => ({ runs: args.context.runs - 1 })),
      /** Counts a sign-out that started. */
      start: assign((args) => ({ runs: args.context.runs + 1 })),
    },
    guards: {
      /**
       * Whether the new session has an address. A session without one, such as a dialog's sign-in
       * without an access key, keeps the ended connection until the commit of its account read.
       */
      addressed: (args) => {
        assertEvent(args.event, 'session.change')
        return args.event.addressed
      },
      /** Whether the sign-out that settles is the last one in progress. */
      last: (args) => args.context.runs === 1,
    },
    types: {
      context: {} as disconnect.Context,
      events: {} as disconnect.Event,
    },
  }).createMachine({
    context: { runs: 0 },
    id: 'disconnect',
    initial: 'idle',
    states: {
      clearing: {
        on: {
          'connection.start': { target: 'signingOut' },
          'signOut.end': [
            {
              actions: 'finish',
              guard: 'last',
              target: 'idle',
            },
            { actions: 'finish', target: 'settled' },
          ],
          'signOut.fail': [
            { actions: 'finish', guard: 'last', target: 'idle' },
            { actions: 'finish' },
          ],
          'signOut.finish': [
            { actions: 'finish', guard: 'last', target: 'idle' },
            { actions: 'finish' },
          ],
          'signOut.start': { actions: 'start' },
        },
        tags: ['signingOut'],
      },
      connected: {
        on: {
          'session.end': { target: 'lapsed' },
          'session.expire': { target: 'expired' },
          'signOut.start': { actions: 'start', target: 'signingOut' },
        },
      },
      expired: {
        on: {
          'connection.start': { target: 'connected' },
          'session.change': { guard: 'addressed', target: 'idle' },
          'session.clear': { target: 'lapsed' },
          'signOut.start': { actions: 'start', target: 'clearing' },
        },
        tags: ['resumable'],
      },
      held: {
        on: {
          'connection.start': { target: 'connected' },
          'session.change': [
            { guard: 'addressed', target: 'connected' },
            { target: 'idle' },
          ],
          'signOut.start': { actions: 'start', target: 'signingOut' },
        },
        tags: ['stale'],
      },
      idle: {
        on: {
          'connection.start': { target: 'connected' },
          'signOut.start': { actions: 'start', target: 'clearing' },
        },
      },
      lapsed: {
        on: {
          'connection.start': { target: 'connected' },
          'session.change': { guard: 'addressed', target: 'idle' },
          'signOut.start': { actions: 'start', target: 'clearing' },
        },
        tags: ['resumable'],
      },
      settled: {
        on: {
          'connection.start': { target: 'signingOut' },
          'signOut.end': [
            { actions: 'finish', guard: 'last', target: 'idle' },
            { actions: 'finish' },
          ],
          'signOut.fail': [
            { actions: 'finish', guard: 'last', target: 'idle' },
            { actions: 'finish' },
          ],
          'signOut.finish': [
            { actions: 'finish', guard: 'last', target: 'idle' },
            { actions: 'finish' },
          ],
          'signOut.start': { actions: 'start' },
        },
        tags: ['signingOut'],
      },
      signingOut: {
        on: {
          'signOut.end': [
            {
              actions: 'finish',
              guard: 'last',
              target: 'idle',
            },
            { actions: 'finish', target: 'settled' },
          ],
          'signOut.fail': [
            { actions: 'finish', guard: 'last', target: 'held' },
            { actions: 'finish' },
          ],
          'signOut.finish': [
            { actions: 'finish', guard: 'last', target: 'idle' },
            { actions: 'finish' },
          ],
          'signOut.start': { actions: 'start' },
        },
        tags: ['signingOut', 'stale'],
      },
    },
  })

  export declare namespace disconnect {
    /** The machine's context. */
    type Context = {
      /** The sign-outs of `disconnect` in progress. */
      runs: number
    }

    /** An event of a connector. */
    type Event =
      | {
          /** wagmi connected this connector here, at a `connect`, a `reconnect`, or a sign-in. */
          type: 'connection.start'
        }
      | {
          /** Whether the new session has an address. `false` without a session. */
          addressed: boolean
          /**
           * The instance's session changed to a new session, a sign-out of the instance completed,
           * or a read emptied the expired session.
           */
          type: 'session.change'
        }
      | {
          /** A read emptied the expired session, or its renewal failed. */
          type: 'session.clear'
        }
      | {
          /** The session ended outside `disconnect`, such as at another tab's sign-out. */
          type: 'session.end'
        }
      | {
          /** The session's access keys expired while wagmi held its connection here. */
          type: 'session.expire'
        }
      | {
          /** A sign-out succeeded and no session remains. */
          type: 'signOut.end'
        }
      | {
          /** The sign-out of a `disconnect` call rejected, and the instance holds no session. */
          type: 'signOut.fail'
        }
      | {
          /** The sign-out of a `disconnect` call resolved, or rejected beside a new session. */
          type: 'signOut.finish'
        }
      | {
          /** A `disconnect` call started its sign-out. */
          type: 'signOut.start'
        }

    /** A running machine. */
    type Actor = ActorRefFrom<typeof disconnect>

    /** A snapshot of the machine. */
    type Snapshot = SnapshotFrom<typeof disconnect>
  }

  /** Returns whether wagmi's connection ended at the expiry of the session's access keys. */
  export function expired(snapshot: disconnect.Snapshot) {
    return snapshot.matches('expired')
  }

  /** Returns whether a failed sign-out of `disconnect` left wagmi connected without a session. */
  export function held(snapshot: disconnect.Snapshot) {
    return snapshot.matches('held')
  }

  /**
   * Returns whether an expiry ended wagmi's connection of this connector, with no other session
   * since, so the next session connects wagmi again.
   */
  export function resumes(snapshot: disconnect.Snapshot) {
    return snapshot.hasTag('resumable')
  }

  /** Returns whether a sign-out of `disconnect` runs, so wagmi's connection waits for it to settle. */
  export function signingOut(snapshot: disconnect.Snapshot) {
    return snapshot.hasTag('signingOut')
  }

  /** Returns whether wagmi can hold the account of a session that `disconnect` ended. */
  export function stale(snapshot: disconnect.Snapshot) {
    return snapshot.hasTag('stale')
  }
}
