/**
 * The dialog plugin of an instance that receives no sign-in plugin. It loads `dialog` from its own
 * chunk, so an app that names its sign-in plugins bundles none of the dialog's code.
 * @module
 */
import {
  assertEvent,
  assign,
  createActor,
  fromCallback,
  setup,
  waitFor,
} from 'xstate'
import { SupersededError } from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import type { dialog } from '../plugins/dialog.js'
import * as Session from '../Session.js'
import * as Api from './Api.js'
import * as PopupWindow from './PopupWindow.js'

/** Milliseconds between two checks of whether the user closed a reserved popup while loading. */
const closeInterval = 100

/** The IDs of the plugins that sign the user in. An instance with none receives {@link plugin}. */
export const signInIds = new Set([
  'backend',
  'device',
  'dialog',
  'email',
  'local',
  'passkey',
  'redirect',
])

/** The ID of a plugin that signs the user in. */
export type SignInId =
  | 'backend'
  | 'device'
  | 'dialog'
  | 'email'
  | 'local'
  | 'passkey'
  | 'redirect'

/** The dialog plugin, with its default options. */
export type Dialog = ReturnType<typeof dialog<{}>>

/**
 * Returns the dialog plugin, whose module loads on the first call of an action. In a browser, the
 * module loads as the instance is created without a saved session or with an expired one, and once
 * the session ends. It then preloads the dialog's frame as `dialog()` does. A page that restores a
 * live session, or renews an expired one through an authorization in progress, loads no code of
 * the dialog before the session ends or an action runs. A sign-in whose load of the module fails in
 * a browser without a connection throws as the loaded sign-in does offline. A revocation or a change
 * of an access key throws the same way.
 */
export function plugin(): Dialog {
  const browser = typeof document !== 'undefined'
  let loading: Promise<Dialog> | undefined
  // The loaded plugin, whose hooks run without a wait. A sign-in registers only once it loads.
  let loaded_plugin: Dialog | undefined
  // Pre-opened popup handed synchronously into the loaded dialog action without mutating or cloning
  // the caller's parameters object.
  let pendingReserved: PopupWindow.Reserved | undefined
  // Monotonic counter of cold sign-ins, so a later sign-in supersedes an earlier one even across
  // the microtask gap after `chunk.loaded` enters `handed`.
  let latest = 0
  // Sign-in actors awaiting the dialog chunk, so a sign-out or another user's sign-in cancels them.
  const waiting = new Set<Pending>()

  /** Consumes the popup reserved for the synchronously-invoked loaded dialog action. */
  const takeReserved = () => {
    const value = pendingReserved
    pendingReserved = undefined
    return value
  }

  /** Passes `reserved` into `fn` across the synchronous start of an async dialog action. */
  const hand = <value>(
    reserved: PopupWindow.Reserved | undefined,
    fn: () => value,
  ): value => {
    pendingReserved = reserved
    try {
      return fn()
    } finally {
      pendingReserved = undefined
    }
  }

  /** Cancels each pre-load sign-in that a sign-out overtook. */
  const cancelOvertaken = () => {
    for (const entry of waiting)
      if (entry.overtaken()) entry.send({ type: 'session.signedOut' })
  }

  /** Loads the dialog plugin once. A failed load, such as offline, lets the next call try again. */
  function load() {
    loading ??= import('./DefaultDialogLoader.js')
      .then((module) => (loaded_plugin = module.create(takeReserved)))
      .catch((error: unknown) => {
        loading = undefined
        throw error
      })
    return loading
  }

  return Plugin.from({
    actions: (context) => {
      let actions: Promise<Actions> | undefined

      /** Returns the actions of the loaded plugin, created once for this instance. */
      function get() {
        actions ??= load()
          .then((loaded) => loaded.actions!(context))
          .catch((error: unknown) => {
            actions = undefined
            throw error
          })
        return actions
      }

      return {
        callback: async () => (await get()).callback(),
        revokeAccessKey: async (
          parameters?: dialog.revokeAccessKey.Parameters,
        ) => {
          const signal = browser ? parameters?.signal : undefined
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const canReserve =
            browser &&
            !loaded_plugin &&
            hasTarget(context.config, context.session.get(), parameters)
          const reserved = canReserve
            ? PopupWindow.reserve(context.config, {
                mode: parameters?.mode,
                redirectUri: parameters?.redirectUri,
                signal,
              })
            : undefined
          if (signal?.aborted) {
            reserved?.popup.close()
            return PopupWindow.until(Promise.resolve(), signal) as never
          }
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) =>
                Api.unloaded(error, { noun: 'revocation' }),
              ),
              signal,
              undefined,
              reserved
                ? { noun: 'revocation', popup: reserved.popup }
                : undefined,
            )
            if (signal?.aborted) throw abortReason(signal)
            if (reserved?.popup.closed)
              throw new DOMException(
                'The user closed the revocation.',
                'AbortError',
              )
            handed = true
            return await hand(reserved, () =>
              loaded.revokeAccessKey(parameters),
            )
          } finally {
            if (!handed) reserved?.popup.close()
          }
        },
        // Without `backend`, the session is the stored one, so the read loads no dialog code. The
        // dialog shows a Tempo ID session, not a `local` plugin's or a guest session beside it, as
        // the loaded plugin does.
        session: async () => {
          const stored = await context.session.load()
          return stored && Session.tempoId(stored) ? stored : null
        },
        signIn: (async (parameters?: dialog.signIn.Parameters) => {
          if (!browser) {
            const loaded = await get().catch((error: unknown) =>
              Api.unloaded(error),
            )
            return await loaded.signIn(parameters)
          }
          const signal = parameters?.signal
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const call = ++latest
          for (const earlier of waiting) earlier.send({ type: 'replace' })
          const change = context.session.change()
          const reserved = !loaded_plugin
            ? PopupWindow.reserve(context.config, {
                fallback: fallbackPopup(context.config, {
                  resource: parameters?.resource,
                }),
                mode: parameters?.mode,
                signal,
              })
            : undefined
          if (signal?.aborted) {
            reserved?.popup.close()
            return PopupWindow.until(Promise.resolve(), signal) as never
          }
          const actor = createActor(
            machines.signIn.provide({
              actions: {
                close: () => {
                  reserved?.popup.close()
                },
              },
              actors: {
                popup: fromCallback<machines.signIn.Event>((args) => {
                  if (!reserved) return
                  if (reserved.popup.closed) {
                    args.sendBack({ type: 'popup.closed' })
                    return
                  }
                  const timer = setInterval(() => {
                    if (reserved.popup.closed)
                      args.sendBack({ type: 'popup.closed' })
                  }, closeInterval)
                  return () => {
                    clearInterval(timer)
                  }
                }),
              },
            }),
          ).start()
          const send = (event: machines.signIn.Event) => {
            if (actor.getSnapshot().status === 'active') actor.send(event)
          }
          const entry: Pending = { overtaken: change.overtaken, send }
          waiting.add(entry)
          let abortError: unknown
          const onAbort = () => {
            abortError = abortReason(signal!)
            send({ type: 'abort' })
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          const detach = () => {
            waiting.delete(entry)
            signal?.removeEventListener('abort', onAbort)
            actor.stop()
          }
          void (async () => {
            await context.session.settled()
            const session = await context.session
              .load()
              .catch(() => context.session.get())
            const current = session ?? context.session.renewing()
            send({
              subject: current ? Session.subject(current) : undefined,
              type: 'restore.settled',
            })
          })()
          let loaded: Actions | undefined
          let loadError: unknown
          void get().then(
            (resolved) => {
              loaded = resolved
              send({
                closed: Boolean(reserved?.popup.closed),
                overtaken: change.overtaken(),
                type: 'chunk.loaded',
              })
            },
            (error: unknown) => {
              try {
                Api.unloaded(error)
              } catch (unloaded) {
                loadError = unloaded
              }
              send({ type: 'chunk.failed' })
            },
          )
          let handed = false
          try {
            const final = await waitFor(actor, machines.done)
            detach()
            if (!machines.handed(final)) {
              const reason = machines.failure(final)
              if (reason === 'aborted') throw abortError
              if (reason === 'closed')
                throw new DOMException(
                  'The user closed the sign-in.',
                  'AbortError',
                )
              if (reason === 'failed') throw loadError
              if (reason === 'replaced')
                throw new DOMException(
                  'A later sign-in replaced this one.',
                  'AbortError',
                )
              throw new SupersededError()
            }
            if (call !== latest)
              throw new DOMException(
                'A later sign-in replaced this one.',
                'AbortError',
              )
            if (signal?.aborted) throw abortReason(signal)
            if (change.overtaken()) throw new SupersededError()
            if (final.context.settled) {
              const current = context.session.get()
              if (
                current !== undefined &&
                Session.subject(current) !== final.context.held
              )
                throw new SupersededError()
            }
            if (reserved?.popup.closed)
              throw new DOMException(
                'The user closed the sign-in.',
                'AbortError',
              )
            handed = true
            return await hand(reserved, () => loaded!.signIn(parameters))
          } finally {
            detach()
            if (!handed) reserved?.popup.close()
          }
        }) as dialog.signIn.Fn,
        signMessage: async (parameters: dialog.signMessage.Parameters) => {
          const signal = browser ? parameters.signal : undefined
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const reserved =
            browser && !loaded_plugin
              ? PopupWindow.reserve(context.config, {
                  fallback: fallbackPopup(context.config, { resource: [] }),
                  mode: parameters.mode,
                  signal,
                })
              : undefined
          if (signal?.aborted) {
            reserved?.popup.close()
            return PopupWindow.until(Promise.resolve(), signal) as never
          }
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) => Api.unloaded(error)),
              signal,
              undefined,
              reserved ? { noun: 'sign-in', popup: reserved.popup } : undefined,
            )
            if (signal?.aborted) throw abortReason(signal)
            if (reserved?.popup.closed)
              throw new DOMException(
                'The user closed the sign-in.',
                'AbortError',
              )
            handed = true
            return await hand(reserved, () => loaded.signMessage(parameters))
          } finally {
            if (!handed) reserved?.popup.close()
          }
        },
        updateAccessKey: async (
          parameters: dialog.updateAccessKey.Parameters,
        ) => {
          const signal = browser ? parameters.signal : undefined
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const canReserve =
            browser &&
            !loaded_plugin &&
            hasTarget(context.config, context.session.get(), parameters) &&
            validLimits(parameters.limits)
          const reserved = canReserve
            ? PopupWindow.reserve(context.config, {
                mode: parameters.mode,
                redirectUri: parameters.redirectUri,
                signal,
              })
            : undefined
          if (signal?.aborted) {
            reserved?.popup.close()
            return PopupWindow.until(Promise.resolve(), signal) as never
          }
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) =>
                Api.unloaded(error, { noun: 'change' }),
              ),
              signal,
              undefined,
              reserved ? { noun: 'change', popup: reserved.popup } : undefined,
            )
            if (signal?.aborted) throw abortReason(signal)
            if (reserved?.popup.closed)
              throw new DOMException(
                'The user closed the change.',
                'AbortError',
              )
            handed = true
            return await hand(reserved, () =>
              loaded.updateAccessKey(parameters),
            )
          } finally {
            if (!handed) reserved?.popup.close()
          }
        },
      } satisfies Actions
    },
    // The loaded plugin adds no member, so its `extend` runs once the module loads, and this one
    // adds none either.
    extend(instance, context) {
      // The instance can be created outside a browser, such as on a server that renders the page.
      if (!browser) return {}

      // The run of the loaded plugin's `extend`, which preloads the frame, once for this instance.
      let extending: Promise<void> | undefined
      /**
       * Loads the plugin, and runs its `extend`. With `read`, the session that this plugin's own
       * read returned, the loaded plugin's `reload` returns it, so the page reads the store once.
       */
      const extend = (read?: { session: Session.Any | undefined }) => {
        // The frame's preload is an optimization, so a failed load leaves the first sign-in to load
        // it, and the instance waits for no load.
        extending ??= load().then(
          (loaded) => {
            // The loaded plugin reads the instance's session again after its read, such as at the
            // end of an authorization in progress, so an earlier read decides only the first step.
            loaded.extend?.(
              instance,
              read
                ? {
                    ...context,
                    session: {
                      ...context.session,
                      reload: () => Promise.resolve(read.session),
                    },
                  }
                : context,
            )
          },
          () => {
            extending = undefined
          },
        )
      }

      // A browser without IntersectionObserver v2 loads the frame on every page, also with a session.
      if (!visibility()) {
        extend()
        return {}
      }
      // A page that restores a live session shows no sign-in, so it loads no code of the dialog until
      // the session ends. A failed read loads it, since the page then shows a sign-in. An
      // authorization that runs, such as the one of `react` at mount, can restore a session or renew
      // an expired one without a sign-in, so the load waits for it.
      void context.session.reload().then(
        async (session) => {
          if (session && !Session.expired(session)) return
          if (session) {
            await context.session.settled()
            // Without an authorization, the instance can keep the expired session, which shows a
            // sign-in.
            const current = context.session.get()
            if (current && !Session.expired(current)) return
          }
          extend({ session })
        },
        () => extend(),
      )
      // The loaded plugin subscribes after the status changes, and a subscription never receives the
      // current status, so `signedOut` reads no store. A renewal, at `reauthorizing`, is a request
      // of the page, so it loads no code of the dialog.
      context.session.status.subscribe((status) => {
        if (status.status === 'signedOut') extend({ session: status.session })
      })
      return {}
    },
    // A sign-out or another user's sign-in cancels pre-load and loaded sign-ins in progress.
    hooks: {
      afterSignIn(context, session) {
        const subject = Session.subject(session)
        for (const entry of waiting)
          entry.send({ subject, type: 'session.signedIn' })
        return loaded_plugin?.hooks?.afterSignIn?.(context, session)
      },
      afterSignOut(context) {
        cancelOvertaken()
        return loaded_plugin?.hooks?.afterSignOut?.(context)
      },
      beforeSignOut(context) {
        if (waiting.size > 0)
          void (async () => {
            await Promise.resolve()
            await context.session.ended()
            cancelOvertaken()
          })()
        if (loaded_plugin) return loaded_plugin.hooks?.beforeSignOut?.(context)
        // A sign-in can register once the module loads, before the sign-out ends, also one that
        // rejects and runs no `afterSignOut`. The loaded hook then closes it. The sign-out waits for
        // no load, and a failed load registers no sign-in.
        void loading?.then(
          (loaded) => loaded.hooks?.beforeSignOut?.(context),
          () => undefined,
        )
      },
    },
    id: 'dialog',
  }) as Dialog
}

/** The actions of the dialog plugin. */
type Actions = ReturnType<NonNullable<Dialog['actions']>>

/** A pre-load sign-in actor paired with its session change check. */
type Pending = {
  /** Returns whether a sign-out overtook this sign-in. */
  overtaken: () => boolean
  /** Sends an event to the pre-load sign-in actor while it is still active. */
  send: (event: machines.signIn.Event) => void
}

/** Returns `signal.reason`, or an `AbortError` when `reason` is absent. */
function abortReason(signal: AbortSignal) {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

/**
 * Returns whether the dialog falls back to a popup without an explicit `mode: 'popup'`: a pushed
 * request, a resource request before a preloaded frame reports resource support, or an `http:` page
 * against an `https:` Tempo ID.
 */
function fallbackPopup(
  config: Plugin.Context['config'],
  options: { resource?: string | readonly string[] | undefined },
) {
  if (config.par ?? Boolean(config.clientSecret || config.clientAssertion))
    return true
  const resource =
    options.resource !== undefined ? options.resource : config.resource
  if (Array.isArray(resource) ? resource.length > 0 : Boolean(resource))
    return true
  try {
    if (
      typeof location !== 'undefined' &&
      location.protocol === 'http:' &&
      new URL(config.url).protocol === 'https:'
    )
      return true
  } catch {
    // Ignore unreadable location or URL.
  }
  return false
}

/**
 * Returns whether an access-key approval has a synchronous target (explicit `accessKey` and
 * `account`, or a matching entry on the loaded session), matching `dialog`'s `target` lookup so
 * missing or guest targets do not flash a blank popup.
 */
function hasTarget(
  config: Plugin.Context['config'],
  session: Session.Any | undefined,
  parameters: dialog.AccessKeyTarget = {},
) {
  const entries = [session?.accessKey, ...(session?.accessKeys ?? [])].filter(
    (entry) =>
      entry !== undefined &&
      (parameters.accessKey === undefined ||
        entry.keyAuthorization.keyId.toLowerCase() ===
          parameters.accessKey.toLowerCase()) &&
      (parameters.account === undefined ||
        entry.account.toLowerCase() === parameters.account.toLowerCase()),
  )
  const entry =
    entries.find(
      (entry) =>
        Number(entry!.chainId) === (parameters.chainId ?? config.chainId),
    ) ??
    (parameters.chainId === undefined &&
    parameters.accessKey !== undefined &&
    entries.length === 1
      ? entries[0]
      : undefined)
  return Boolean(
    (parameters.accessKey ?? entry?.keyAuthorization.keyId) &&
    (parameters.account ?? entry?.account),
  )
}

/**
 * Returns whether `limits` pass the synchronous validation of `updateAccessKey` (non-negative
 * limits and no duplicate token addresses), so invalid limits do not flash a blank popup.
 */
function validLimits(limits: dialog.updateAccessKey.Parameters['limits'] = []) {
  return (
    limits.every((entry) => entry.limit >= 0n) &&
    limits.every(
      (entry, index) =>
        !limits
          .slice(0, index)
          .some(
            (earlier) =>
              earlier.token.toLowerCase() === entry.token.toLowerCase(),
          ),
    )
  )
}

/**
 * Returns whether the browser reports whether anything covers an element, with IntersectionObserver
 * v2. Without it, `dialog()` loads the frame on every page.
 */
function visibility() {
  return (
    typeof IntersectionObserverEntry !== 'undefined' &&
    'isVisible' in IntersectionObserverEntry.prototype
  )
}

/** State machines of the default dialog wrapper. */
export namespace machines {
  /**
   * Coordinates a sign-in while the lazy dialog chunk loads: holds off other-user supersession
   * until startup restore settles, cancels on abort, popup close, sign-out, load failure, or
   * another user's sign-in, and hands off to the loaded plugin otherwise.
   */
  export const signIn = setup({
    actions: {
      /** Closes any reserved popup window. Provided by {@link plugin}. */
      close: () => {},
      recordAborted: assign({ failure: () => 'aborted' as const }),
      recordClosed: assign({ failure: () => 'closed' as const }),
      recordFailed: assign({ failure: () => 'failed' as const }),
      recordHeld: assign({
        held: (args) => {
          assertEvent(args.event, 'restore.settled')
          return args.event.subject
        },
        settled: () => true,
      }),
      recordReplaced: assign({ failure: () => 'replaced' as const }),
      recordSuperseded: assign({ failure: () => 'superseded' as const }),
    },
    actors: {
      /**
       * Polls a reserved popup window for user close while the dialog chunk loads. Provided by
       * {@link plugin}.
       */
      popup: fromCallback<signIn.Event>(() => {}),
    },
    guards: {
      closed: (args) => {
        assertEvent(args.event, 'chunk.loaded')
        return args.event.closed
      },
      differentUser: (args) => {
        assertEvent(args.event, 'session.signedIn')
        return args.context.held !== args.event.subject
      },
      overtaken: (args) => {
        assertEvent(args.event, 'chunk.loaded')
        return args.event.overtaken
      },
    },
    types: {
      context: {} as signIn.Context,
      events: {} as signIn.Event,
    },
  }).createMachine({
    context: {
      failure: undefined,
      held: undefined,
      settled: false,
    },
    id: 'defaultDialogSignIn',
    initial: 'waiting',
    states: {
      cancelled: { type: 'final' },
      handed: { type: 'final' },
      waiting: {
        initial: 'restoring',
        invoke: { src: 'popup' },
        on: {
          abort: {
            actions: ['recordAborted', 'close'],
            target: 'cancelled',
          },
          'chunk.failed': {
            actions: ['recordFailed', 'close'],
            target: 'cancelled',
          },
          'chunk.loaded': [
            {
              actions: ['recordSuperseded', 'close'],
              guard: 'overtaken',
              target: 'cancelled',
            },
            {
              actions: ['recordClosed', 'close'],
              guard: 'closed',
              target: 'cancelled',
            },
            { target: 'handed' },
          ],
          'popup.closed': {
            actions: ['recordClosed', 'close'],
            target: 'cancelled',
          },
          replace: {
            actions: ['recordReplaced', 'close'],
            target: 'cancelled',
          },
          'session.signedOut': {
            actions: ['recordSuperseded', 'close'],
            target: 'cancelled',
          },
        },
        states: {
          restoring: {
            on: {
              'restore.settled': {
                actions: 'recordHeld',
                target: 'settled',
              },
            },
          },
          settled: {
            on: {
              'session.signedIn': {
                actions: ['recordSuperseded', 'close'],
                guard: 'differentUser',
                target: '#defaultDialogSignIn.cancelled',
              },
            },
          },
        },
      },
    },
  })

  export declare namespace signIn {
    /** The running actor of {@link signIn}. */
    export type Actor = ReturnType<typeof createActor<typeof signIn>>

    /** The context of {@link signIn}. */
    export type Context = {
      /** Why the pre-load sign-in cancelled, when in `cancelled`. */
      failure: Failure | undefined
      /** The subject held once startup restore settled, or `undefined` while restoring or signed out. */
      held: string | undefined
      /** Whether startup restore settled before the wait ended. */
      settled: boolean
    }

    /** An event of {@link signIn}. */
    export type Event =
      | {
          /** The caller's `AbortSignal` aborted while the chunk loaded. */
          type: 'abort'
        }
      | {
          /** Loading the lazy dialog chunk failed. */
          type: 'chunk.failed'
        }
      | {
          /** Whether the user closed the reserved popup window before handoff. */
          closed: boolean
          /** Whether a sign-out overtook this sign-in before handoff. */
          overtaken: boolean
          /** Loading the lazy dialog chunk succeeded. */
          type: 'chunk.loaded'
        }
      | {
          /** The user closed the reserved popup window while the chunk loaded. */
          type: 'popup.closed'
        }
      | {
          /** A later sign-in replaced this one while the chunk loaded. */
          type: 'replace'
        }
      | {
          /** The subject held after startup restore settled, or `undefined` when signed out. */
          subject: string | undefined
          /** Startup session restore settled. */
          type: 'restore.settled'
        }
      | {
          /** The subject that signed in while the chunk loaded. */
          subject: string
          /** Another sign-in committed a session while the chunk loaded. */
          type: 'session.signedIn'
        }
      | {
          /** A sign-out overtook this sign-in while the chunk loaded. */
          type: 'session.signedOut'
        }

    /** Why a pre-load sign-in cancelled before handing off to the loaded plugin. */
    export type Failure =
      | 'aborted'
      | 'closed'
      | 'failed'
      | 'replaced'
      | 'superseded'

    /** The snapshot of {@link signIn}. */
    export type Snapshot = ReturnType<Actor['getSnapshot']>
  }

  /** Returns whether the pre-load sign-in finished waiting (handed off or cancelled). */
  export function done(snapshot: signIn.Snapshot): boolean {
    return snapshot.status === 'done'
  }

  /** Returns why the pre-load sign-in cancelled, or `undefined` if it did not cancel. */
  export function failure(
    snapshot: signIn.Snapshot,
  ): signIn.Failure | undefined {
    return snapshot.context.failure
  }

  /** Returns whether the pre-load sign-in handed off to the loaded dialog plugin. */
  export function handed(snapshot: signIn.Snapshot): boolean {
    return snapshot.matches('handed')
  }
}
