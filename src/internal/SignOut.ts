/**
 * Tracks public sign-outs through the instance's hooks and session cleanup.
 * @module
 */
import {
  type Actor as XStateActor,
  assign,
  createActor,
  setup,
  type SnapshotFrom,
} from 'xstate'

/** Creates the sign-out lifecycle for one instance. */
export function create() {
  const actor = createActor(machines.signOut).start()
  return {
    finish: () => actor.send({ type: 'signOut.finish' }),
    start: () => actor.send({ type: 'signOut.start' }),
    version: () => machines.version(actor.getSnapshot()),
  }
}

/** The lifecycle of overlapping sign-out calls on one instance. */
export namespace machines {
  /** Counts every start, including calls that join the session's cleanup. */
  export const signOut = setup({
    actions: {
      finish: assign((args) => ({ pending: args.context.pending - 1 })),
      start: assign((args) => ({
        generation: args.context.generation + 1,
        pending: args.context.pending + 1,
      })),
    },
    guards: { last: (args) => args.context.pending === 1 },
    types: {
      context: {} as signOut.Context,
      events: {} as signOut.Event,
    },
  }).createMachine({
    context: { generation: 0, pending: 0 },
    initial: 'idle',
    states: {
      idle: {
        on: { 'signOut.start': { actions: 'start', target: 'pending' } },
      },
      pending: {
        on: {
          'signOut.finish': [
            { actions: 'finish', guard: 'last', target: 'idle' },
            { actions: 'finish' },
          ],
          'signOut.start': { actions: 'start' },
        },
      },
    },
  })

  export declare namespace signOut {
    /** The calls whose completion makes a saved hint usable again. */
    type Context = {
      /** The number of calls that started. */
      generation: number
      /** The number whose hooks or session cleanup have not settled. */
      pending: number
    }
    /** The public call starts or settles. */
    type Event = { type: 'signOut.finish' } | { type: 'signOut.start' }
    /** The instance's actor. */
    type Actor = XStateActor<typeof signOut>
    /** The state after the last event. */
    type Snapshot = SnapshotFrom<typeof signOut>
  }

  /** The idle generation, or nothing while any sign-out runs. */
  export function version(snapshot: signOut.Snapshot) {
    return snapshot.matches('idle') ? snapshot.context.generation : undefined
  }
}
