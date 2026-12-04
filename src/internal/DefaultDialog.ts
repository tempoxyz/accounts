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
export function plugin(options: plugin.Options = {}): Dialog {
  const {
    browser = typeof document !== 'undefined',
    load: loadPlugin = () =>
      import('./DefaultDialogLoader.js').then((module) => module.create()),
    reserve: reservePopup = PopupWindow.reserve,
    visibility: hasVisibility = visibility,
  } = options
  let loading: Promise<Dialog> | undefined
  // The loaded plugin, whose hooks run without a wait. A sign-in registers only once it loads.
  let loaded_plugin: Dialog | undefined

  /** Loads the dialog plugin once. A failed load, such as offline, lets the next call try again. */
  function load() {
    loading ??= loadPlugin()
      .then((loaded) => (loaded_plugin = loaded))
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
            Boolean(
              (parameters?.accessKey && parameters?.account) ||
              context.session.get(),
            )
          const reserved = canReserve
            ? reservePopup(context.config, {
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
          const reserved =
            browser && !loaded_plugin
              ? reservePopup(context.config, {
                  mode: popupMode(context.config, {
                    mode: parameters?.mode,
                    pushes: true,
                  }),
                  signal,
                })
              : undefined
          let handed = false
          try {
            const loaded = await PopupWindow.until(
              get().catch((error: unknown) => Api.unloaded(error)),
              signal,
            )
            if (change?.overtaken()) throw new SupersededError()
            handed = true
            return await loaded.signIn(
              reserved
                ? PopupWindow.attach(parameters ?? {}, reserved)
                : parameters,
            )
          } finally {
            if (!handed) reserved?.popup?.close()
          }
        }) as dialog.signIn.Fn,
        signMessage: async (parameters: dialog.signMessage.Parameters) => {
          const signal = browser ? parameters.signal : undefined
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const reserved =
            browser && !loaded_plugin
              ? reservePopup(context.config, {
                  mode: popupMode(context.config, {
                    mode: parameters.mode,
                    pushes: false,
                  }),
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
            Boolean(
              (parameters.accessKey && parameters.account) ||
              context.session.get(),
            )
          const reserved = canReserve
            ? reservePopup(context.config, {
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
      if (!hasVisibility()) {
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
    // A sign-out closes the loaded plugin's sign-ins in progress. Before the load, none runs.
    hooks: {
      afterSignIn: (context, session) =>
        loaded_plugin?.hooks?.afterSignIn?.(context, session),
      afterSignOut: (context) => loaded_plugin?.hooks?.afterSignOut?.(context),
      beforeSignOut(context) {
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

export declare namespace plugin {
  type Options = {
    /** Whether the instance runs in a browser page. Defaults to `typeof document !== 'undefined'`. */
    browser?: boolean | undefined
    /** Loads the dialog plugin chunk. Defaults to importing `DefaultDialogLoader`. */
    load?: (() => Promise<Dialog>) | undefined
    /** Reserves a popup window synchronously before loading the dialog chunk. */
    reserve?: typeof PopupWindow.reserve | undefined
    /** Returns whether IntersectionObserver v2 visibility is available. */
    visibility?: (() => boolean) | undefined
  }
}

/** The actions of the dialog plugin. */
type Actions = ReturnType<NonNullable<Dialog['actions']>>

/**
 * Returns `'popup'` when the dialog opens in a popup directly: explicit popup mode, an `http:`
 * page against an `https:` Tempo ID, or a pushed sign-in request.
 */
function popupMode(
  config: Plugin.Context['config'],
  options: { mode?: 'iframe' | 'popup' | undefined; pushes: boolean },
): 'iframe' | 'popup' | undefined {
  if (options.mode === 'popup') return 'popup'
  if (
    options.pushes &&
    (config.par ?? Boolean(config.clientSecret || config.clientAssertion))
  )
    return 'popup'
  try {
    if (
      typeof location !== 'undefined' &&
      location.protocol === 'http:' &&
      new URL(config.url).protocol === 'https:'
    )
      return 'popup'
  } catch {
    // Ignore unreadable location or URL.
  }
  return options.mode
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
