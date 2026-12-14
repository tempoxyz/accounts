/**
 * The lifecycle of one session entry and its protected signing keys. A reservation records
 * new key IDs on the previous primary. Publication commits their ownership in one write.
 * @module
 */
import {
  type ActorRefFrom,
  assign,
  createActor,
  fromPromise,
  setup,
  type SnapshotFrom,
  toPromise,
} from 'xstate'

/** Runs one operation under the device store's entry lock. A read returns only the available keys. */
export async function run(work: run.Work) {
  const actor = createActor(
    machines.entry.provide({
      actors: {
        ...('install' in work
          ? {
              install: fromPromise(work.install),
              reserve: fromPromise(work.reserve),
            }
          : {}),
        ...('open' in work ? { open: fromPromise(work.open) } : {}),
        ...('publish' in work ? { publish: fromPromise(work.publish) } : {}),
        ...('retire' in work ? { retire: fromPromise(work.retire) } : {}),
      },
    }),
  )
  const finished = toPromise(actor)
  actor.start().send({ type: work.type })
  return await finished
}

export declare namespace run {
  /** The native I/O for the operation. The machine owns its order. */
  type Work =
    | {
        /** The change needs no new signing keys. */
        type: 'write.start'
        /** Commits the new references. */
        publish: () => Promise<void>
        /** Deletes keys the new primary no longer references. */
        retire: () => Promise<void>
      }
    | {
        /** The operation resumes the durable list after interruption. */
        type: 'cleanup.resume'
        /** Deletes the listed keys, then clears the list. */
        retire: () => Promise<void>
      }
    | {
        /** The change introduces at least one protected signing key. */
        type: 'install.start'
        /** Installs previously unreferenced keys in their protected slots. */
        install: () => Promise<void>
        /** Commits the new references. */
        publish: () => Promise<void>
        /** Records every new ID for rollback without replacing the previous session. */
        reserve: () => Promise<void>
        /** Deletes keys the new primary no longer references. */
        retire: () => Promise<void>
      }
    | {
        /** A cold read or foreground restoration opens the referenced keys. */
        type: 'read.start'
        /** Reads the keys and leaves each unavailable key without material. */
        open: () => Promise<Material>
      }
}

/** The protected key slots named by one primary. A refused read leaves its slot empty. */
type Material = readonly (readonly [id: string, key: string | undefined])[]

/** Machines for the device keychain. */
export namespace machines {
  /** Per-entry recovery. A fresh actor reads durable references instead of trusting process state. */
  export const entry = setup({
    actions: {
      hold: assign((_args, material: Material) => ({ material })),
    },
    actors: {
      /** The runner installs the newly reserved keys. */
      install: fromPromise(async () => {}),
      /** The runner reads each referenced key, including on foreground restoration. */
      open: fromPromise<Material>(() => Promise.resolve([])),
      /** The runner replaces the primary. */
      publish: fromPromise(async () => {}),
      /** The runner persists the rollback list. */
      reserve: fromPromise(async () => {}),
      /** The runner deletes retired entries and clears their list. */
      retire: fromPromise(async () => {}),
    },
    guards: {
      omitted: (_args, material: Material) =>
        material.some(([, key]) => key === undefined),
    },
    types: {
      context: {} as entry.Context,
      events: {} as entry.Event,
      output: {} as Material,
    },
  }).createMachine({
    context: { material: [] },
    initial: 'ready',
    output: (args) => args.context.material,
    states: {
      ready: {
        on: {
          'cleanup.resume': 'retiring',
          'install.start': 'reserving',
          'read.start': 'opening',
          'write.start': 'publishing',
        },
      },
      reserving: {
        invoke: { id: 'reserve', src: 'reserve', onDone: 'installing' },
      },
      installing: {
        invoke: { id: 'install', src: 'install', onDone: 'publishing' },
      },
      publishing: {
        invoke: { id: 'publish', src: 'publish', onDone: 'retiring' },
      },
      retiring: { invoke: { id: 'retire', src: 'retire', onDone: 'complete' } },
      opening: {
        invoke: {
          id: 'open',
          src: 'open',
          onDone: [
            {
              guard: { type: 'omitted', params: (args) => args.event.output },
              actions: { type: 'hold', params: (args) => args.event.output },
              target: 'locked',
            },
            {
              actions: { type: 'hold', params: (args) => args.event.output },
              target: 'readable',
            },
          ],
        },
      },
      complete: { type: 'final' },
      locked: { type: 'final' },
      readable: { type: 'final' },
    },
  })

  export declare namespace entry {
    /** The actor for the entry operation. */
    type Actor = ActorRefFrom<typeof entry>
    /** The protected slots read by this operation. */
    type Context = {
      /** The available material. A refused slot stays empty. */
      material: Material
    }
    /** The operation that the entry lock admitted. */
    type Event = { type: run.Work['type'] }
    /** The entry's current state and available signing material. */
    type Snapshot = SnapshotFrom<typeof entry>
  }
}
