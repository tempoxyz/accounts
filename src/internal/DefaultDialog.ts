/**
 * The dialog plugin of an instance that receives no sign-in plugin. It loads `dialog` from its own
 * chunk, so an app that names its sign-in plugins bundles none of the dialog's code.
 * @module
 */
import { SupersededError } from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import type { dialog } from '../plugins/dialog.js'
import * as Session from '../Session.js'
import * as Api from './Api.js'
import * as PopupWindow from './PopupWindow.js'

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
  // Sign-ins awaiting the dialog chunk, so a sign-out or another user's sign-in cancels them at once.
  const pending = new Set<Pending>()

  /** Aborts each pre-load sign-in that a sign-out overtook. */
  const abort = () => {
    for (const entry of pending)
      if (entry.overtaken()) entry.controller.abort(new SupersededError())
  }

  /** Loads the dialog plugin once. A failed load, such as offline, lets the next call try again. */
  function load() {
    loading ??= import('./DefaultDialogLoader.js')
      .then((module) => (loaded_plugin = module.create()))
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
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) =>
                Api.unloaded(error, { noun: 'revocation' }),
              ),
              signal,
            )
            handed = true
            return await loaded.revokeAccessKey(
              reserved
                ? PopupWindow.attach(parameters ?? {}, reserved)
                : parameters,
            )
          } finally {
            if (!handed) reserved?.popup?.close()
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
          const signal = browser ? parameters?.signal : undefined
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const change = browser ? context.session.change() : undefined
          const supersede = browser ? new AbortController() : undefined
          const entry: Pending | undefined =
            change && supersede
              ? {
                  controller: supersede,
                  held: { status: 'restoring' },
                  overtaken: change.overtaken,
                }
              : undefined
          if (entry) {
            pending.add(entry)
            void (async () => {
              await context.session.settled()
              const session = await context.session
                .load()
                .catch(() => context.session.get())
              entry.held = {
                session: session ?? context.session.renewing(),
                status: 'settled',
              }
            })()
          }
          const reserved =
            browser && !loaded_plugin
              ? PopupWindow.reserve(context.config, {
                  fallback: fallbackPopup(context.config, {
                    resource: parameters?.resource,
                  }),
                  mode: parameters?.mode,
                  signal,
                })
              : undefined
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) => Api.unloaded(error)),
              signal,
              supersede?.signal,
            )
            if (entry) pending.delete(entry)
            if (change?.overtaken()) throw new SupersededError()
            handed = true
            return await loaded.signIn(
              reserved
                ? PopupWindow.attach(parameters ?? {}, reserved)
                : parameters,
            )
          } finally {
            if (entry) pending.delete(entry)
            if (!handed) reserved?.popup?.close()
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
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) => Api.unloaded(error)),
              signal,
            )
            handed = true
            return await loaded.signMessage(
              reserved ? PopupWindow.attach(parameters, reserved) : parameters,
            )
          } finally {
            if (!handed) reserved?.popup?.close()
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
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) =>
                Api.unloaded(error, { noun: 'change' }),
              ),
              signal,
            )
            handed = true
            return await loaded.updateAccessKey(
              reserved ? PopupWindow.attach(parameters, reserved) : parameters,
            )
          } finally {
            if (!handed) reserved?.popup?.close()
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
        for (const entry of pending)
          if (
            entry.held.status === 'settled' &&
            !Session.same(entry.held.session, session)
          )
            entry.controller.abort(new SupersededError())
        return loaded_plugin?.hooks?.afterSignIn?.(context, session)
      },
      afterSignOut(context) {
        abort()
        return loaded_plugin?.hooks?.afterSignOut?.(context)
      },
      beforeSignOut(context) {
        if (pending.size > 0)
          void (async () => {
            await Promise.resolve()
            await context.session.ended()
            abort()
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

/** A sign-in awaiting the lazy dialog chunk before handing off to the loaded plugin. */
type Pending = {
  /** Aborts the chunk wait and closes any reserved popup. */
  controller: AbortController
  /** The session held once startup restores settled, or `restoring` until then. */
  held:
    | { status: 'restoring' }
    | { session: Session.Any | undefined; status: 'settled' }
  /** Returns whether a sign-out overtook this sign-in. */
  overtaken: () => boolean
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
