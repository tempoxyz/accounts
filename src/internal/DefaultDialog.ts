/**
 * The dialog plugin of an instance that receives no sign-in plugin. It loads `dialog` from its own
 * chunk, so an app that names its sign-in plugins bundles none of the dialog's code.
 * @module
 */
import { Address, Solidity, Value } from 'ox'
import {
  assertEvent,
  assign,
  createActor,
  fromCallback,
  setup,
  waitFor,
} from 'xstate'
import { type Accounts, SupersededError } from '../Accounts.js'
import type { Permissions } from '../Permissions.js'
import * as Plugin from '../Plugin.js'
import type { dialog, Handoff } from '../plugins/dialog.js'
import * as Session from '../Session.js'
import * as Api from './Api.js'
import type * as Funding from './Funding.js'
import * as Mount from './Mount.js'
import * as PopupWindow from './PopupWindow.js'
import * as SignIn from './SignIn.js'

/** Milliseconds between two checks of whether the user closed a reserved popup while loading. */
const closeInterval = 100

/** Seconds in each unit of a duration string, matching `Permissions.resolve`. */
const durationUnits = {
  d: 86_400,
  h: 3_600,
  m: 60,
  s: 1,
  w: 604_800,
} as const

/** Decimal funding amount of up to 18 digits and 18 decimals, matching `Request.fundingParameters`. */
const fundingAmount = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/

/** Smallest expiry that holds milliseconds in place of Unix seconds, matching `Request.millisecondExpiry`. */
const millisecondExpiry = 1e12

/** The zero address refused in scope recipients and limit spenders. */
const zeroAddress = '0x0000000000000000000000000000000000000000'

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
 * module loads after the page renders and any mount authorization settles without a saved session
 * or with an expired one, and once the session ends. It then preloads the dialog's frame as
 * `dialog()` does. A page that restores a
 * live session, or renews an expired one through an authorization in progress, loads no code of
 * the dialog before the session ends or an action runs. A sign-in whose load of the module fails
 * throws `Accounts.RequestError` with `server_error` and status 0, and the next call loads it again.
 * A revocation or a change of an access key throws the same way.
 */
export function plugin(): Dialog {
  const browser = typeof document !== 'undefined'
  let loading: Promise<Dialog> | undefined
  // The loaded plugin, whose hooks run without a wait. A sign-in registers only once it loads.
  let loaded_plugin: Dialog | undefined
  // Full sign-in validator from the loaded chunk, so warm calls validate token lists before replacing.
  let loaded_validate:
    | typeof import('./DefaultDialogLoader.js').validateSignIn
    | undefined
  // Pre-computed state handed synchronously into the loaded dialog action without mutating or
  // cloning the caller's parameters object.
  let pendingHandoff: Handoff | undefined
  // Monotonic counter of dialog authorizations (`signIn` and `signMessage`), so a later call
  // supersedes an earlier one even across the microtask gap after `chunk.loaded` enters `handed`.
  let nextCall = 0
  // Call ID of the latest committed authorization (deferred calls commit only after validation).
  let latest = 0
  // Pre-load `signIn` and `signMessage` actors awaiting the dialog chunk, so a later call replaces
  // them and a sign-out or another user's sign-in cancels session-scoped sign-ins.
  const waiting = new Set<Pending>()
  // The instance, once `extend` runs, whose `session.get` renews an expired session in `session`.
  let instance: Accounts | undefined

  /** Consumes the handoff prepared for the synchronously-invoked loaded dialog action. */
  const takeHandoff = () => {
    const value = pendingHandoff
    pendingHandoff = undefined
    return value
  }

  /** Passes `handoff` into `fn` across the synchronous start of an async dialog action. */
  const hand = <value>(
    handoff: Handoff | undefined,
    fn: () => value,
  ): value => {
    pendingHandoff = handoff
    try {
      return fn()
    } finally {
      pendingHandoff = undefined
    }
  }

  /** Cancels each pre-load sign-in that a sign-out overtook. */
  const cancelOvertaken = () => {
    for (const entry of waiting)
      if (entry.overtaken?.()) entry.send({ type: 'session.signedOut' })
  }

  /** Loads the dialog plugin once. A failed load, such as offline, lets the next call try again. */
  function load() {
    loading ??= import('./DefaultDialogLoader.js')
      .then((module) => {
        loaded_validate = module.validateSignIn
        return (loaded_plugin = module.create(takeHandoff))
      })
      .catch((error: unknown) => {
        loading = undefined
        throw error
      })
    return loading
  }

  return Plugin.from({
    actions: (context) => {
      let actions: Promise<Actions> | undefined
      // The loaded plugin's actions once created, so warm calls enter synchronously without a
      // microtask gap before popup reservation.
      let loaded_actions: Actions | undefined

      /** Returns the actions of the loaded plugin, created once for this instance. */
      function get() {
        actions ??= load()
          .then((loaded) => {
            loaded_actions ??= loaded.actions!(context)
            const entries = [...waiting]
            for (const entry of entries) {
              if (!entry.validate) continue
              if (!entry.ready?.()) continue
              try {
                entry.validate()
              } catch (error) {
                entry.fail?.(error)
                continue
              }
              if (!entry.ready?.()) continue
              latest = entry.call
              for (const earlier of entries) {
                if (earlier === entry) break
                earlier.send({ type: 'replace' })
              }
            }
            return loaded_actions
          })
          .catch((error: unknown) => {
            actions = undefined
            throw error
          })
        return actions
      }

      /** Returns the loaded plugin's actions synchronously when the chunk has already loaded. */
      function ready() {
        if (loaded_actions) return loaded_actions
        if (!loaded_plugin) return undefined
        loaded_actions = loaded_plugin.actions!(context)
        actions ??= Promise.resolve(loaded_actions)
        return loaded_actions
      }

      /**
       * Reserves any requested or fallback popup, waits for the dialog chunk through
       * {@link machines.signIn}, and hands off to `invoke` while honoring abort, popup close,
       * replacement by a later `signIn` or `signMessage`, and (with `change`) sign-out or another
       * user's sign-in.
       */
      async function awaitChunk<value>(options: {
        accessKey?: Handoff['accessKey'] | undefined
        call: number
        change?: ReturnType<typeof context.session.change> | undefined
        invoke: (loaded: Actions) => Promise<value>
        mode?: 'iframe' | 'popup' | undefined
        reserve?: boolean | undefined
        resource?: string | readonly string[] | undefined
        signal?: AbortSignal | undefined
        validate?: (() => void) | undefined
      }): Promise<value> {
        const {
          accessKey,
          call,
          change,
          invoke,
          mode,
          reserve = true,
          resource,
          signal,
          validate,
        } = options
        const reserved = reserve
          ? PopupWindow.reserve(context.config, {
              fallback: fallbackPopup(context.config, { resource }),
              mode,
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
        let loaded: Actions | undefined
        let loadError: unknown
        const entry: Pending = {
          call,
          fail: (error) => {
            loadError = error
            send({ type: 'chunk.failed' })
          },
          overtaken: change?.overtaken,
          ready: () =>
            actor.getSnapshot().status === 'active' &&
            !signal?.aborted &&
            !reserved?.popup.closed &&
            !(change?.overtaken() ?? false),
          send,
          validate,
        }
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
        if (change)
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
        void get().then(
          (resolved) => {
            loaded = resolved
            send({
              closed: Boolean(reserved?.popup.closed),
              overtaken: change?.overtaken() ?? false,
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
          if (change?.overtaken()) throw new SupersededError()
          if (change && final.context.settled) {
            const current = context.session.get()
            if (
              current !== undefined &&
              Session.subject(current) !== final.context.held
            )
              throw new SupersededError()
          }
          if (reserved?.popup.closed)
            throw new DOMException('The user closed the sign-in.', 'AbortError')
          handed = true
          return await hand({ accessKey, change, reserved }, () =>
            invoke(loaded!),
          )
        } finally {
          detach()
          if (!handed) reserved?.popup.close()
        }
      }

      return {
        callback: async () => (await get()).callback(),
        revokeAccessKey: async (
          parameters?: dialog.revokeAccessKey.Parameters,
        ) => {
          const signal = browser ? parameters?.signal : undefined
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const loaded = ready()
          if (loaded) return await loaded.revokeAccessKey(parameters)
          const canReserve =
            browser &&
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
            return await hand({ reserved }, () =>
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
          // A call that starts while a callback inside an authorization runs, such as a plugin's
          // `restore` hook, can run in that callback, which the renewal waits for. A call that
          // starts before it cannot, so only such a call waits for the renewal.
          const nested = context.session.delegating?.() === true
          const live = await context.session.load({ expired: 'keep' })
          if (live) return Session.tempoId(live) ? live : null
          // An expired access key renews from the browser's Tempo ID session, as the loaded plugin
          // renews it, so the page shows no sign-in. A renewal in progress holds the expired
          // session in `renewing`, and `session.get` waits for it.
          const expired = context.session.get() ?? context.session.renewing()
          // Where `session.get` authorizes nothing, its `restore` hooks run outside an authorization,
          // so a call in one would wait for itself, and the call renews nothing either.
          const renews =
            expired !== undefined &&
            Session.tempoId(expired) &&
            !nested &&
            Api.reauthorizes(context.config)
          const stored =
            renews && instance
              ? await instance.session
                  .get({ reauthorize: true })
                  .catch(() => context.session.load())
              : await context.session.load()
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
          // Validate options before replacing any in-flight cold call or reserving a popup,
          // matching the loaded plugin's order before `slot(auth).send({ type: 'replace' })`.
          const source =
            parameters?.challenge === undefined
              ? context.challenge()
              : undefined
          const accessKey = SignIn.accessKey(context, parameters?.accessKey, {
            challenge:
              parameters?.challenge !== undefined || source !== undefined,
          })
          const funding = parameters?.funding
          const handoff: Handoff = { accessKey: { value: accessKey } }
          const loaded = ready()
          if (loaded)
            if (!sameOrigin(context.config))
              return await hand(handoff, () => loaded.signIn(parameters))
            else {
              loaded_validate?.(context.config, {
                accessKey,
                funding,
              })
              if (signal?.aborted)
                return PopupWindow.until(Promise.resolve(), signal) as never
              latest = ++nextCall
              for (const earlier of waiting) earlier.send({ type: 'replace' })
              return await hand(handoff, () => loaded.signIn(parameters))
            }
          if (!sameOrigin(context.config)) {
            const resolved = await PopupWindow.until(
              get().catch((error: unknown) => Api.unloaded(error)),
              signal,
            )
            if (signal?.aborted) throw abortReason(signal)
            return await hand(handoff, () => resolved.signIn(parameters))
          }
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const invalid =
            !validFunding(funding) ||
            (accessKey !== undefined && !validPermissions(accessKey))
          const defer =
            invalid ||
            (waiting.size > 0 &&
              accessKey !== undefined &&
              needsFullValidation(accessKey))
          const mode = parameters?.mode
          const resource = parameters?.resource
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const call = ++nextCall
          if (!defer) {
            latest = call
            for (const earlier of waiting) earlier.send({ type: 'replace' })
          }
          const change = context.session.change({
            followsSignOut: true,
            signIn: true,
          })
          return await awaitChunk({
            accessKey: handoff.accessKey,
            call,
            change,
            invoke: (resolved) => resolved.signIn(parameters),
            mode,
            reserve: !invalid,
            resource,
            signal,
            validate: defer
              ? () => loaded_validate?.(context.config, { accessKey, funding })
              : undefined,
          }).finally(change.release)
        }) as dialog.signIn.Fn,
        signMessage: async (parameters: dialog.signMessage.Parameters) => {
          if (!browser) {
            const loaded = await get().catch((error: unknown) =>
              Api.unloaded(error),
            )
            return await loaded.signMessage(parameters)
          }
          const signal = parameters.signal
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const loaded = ready()
          if (!sameOrigin(context.config)) {
            if (loaded) return await loaded.signMessage(parameters)
            const resolved = await PopupWindow.until(
              get().catch((error: unknown) => Api.unloaded(error)),
              signal,
            )
            if (signal?.aborted) throw abortReason(signal)
            return await resolved.signMessage(parameters)
          }
          const mode = loaded ? undefined : parameters.mode
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const call = ++nextCall
          latest = call
          for (const earlier of waiting) earlier.send({ type: 'replace' })
          if (loaded) return await loaded.signMessage(parameters)
          return await awaitChunk({
            call,
            invoke: (resolved) => resolved.signMessage(parameters),
            mode,
            resource: [],
            signal,
          })
        },
        updateAccessKey: async (
          parameters: dialog.updateAccessKey.Parameters,
        ) => {
          const signal = browser ? parameters.signal : undefined
          if (signal?.aborted)
            return PopupWindow.until(Promise.resolve(), signal) as never
          const loaded = ready()
          if (loaded) return await loaded.updateAccessKey(parameters)
          const canReserve =
            browser &&
            hasTarget(context.config, context.session.get(), parameters) &&
            (parameters.limits !== undefined ||
              parameters.scopes !== undefined) &&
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
            return await hand({ reserved }, () =>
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
    extend(accounts, context) {
      instance = accounts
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
              accounts,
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
      const follow = () => {
        // The loaded plugin subscribes after the status changes, and a subscription never receives
        // the current status, so `signedOut` reads no store. A renewal, at `reauthorizing`, is a
        // request of the page, so it loads no code of the dialog.
        context.session.status.subscribe((status) => {
          if (status.status === 'signedOut') extend({ session: status.session })
        })
      }
      // The first load's `signedOut` ends no session: the page's authorization at mount can still
      // restore one, so the read below decides. Only the ends after the first load load the chunk.
      if (context.session.status.get().status === 'pending') {
        const stop = context.session.status.subscribe((status) => {
          if (status.status === 'pending') return
          stop()
          follow()
        })
      } else follow()
      // A page that restores a live session shows no sign-in, so it loads no code of the dialog until
      // the session ends. A failed read loads it, since the page then shows a sign-in. An
      // authorization that runs, such as the one of `react` at mount, can restore a session or renew
      // an expired one without a sign-in, so the load waits for it.
      void context.session.reload().then(
        async (session) => {
          if (session && !Session.expired(session)) return
          // The page starts its mount authorization as it renders, after this read, and can start
          // it after a read of its own, so the chunk waits for the page and for its reads first, as
          // the loaded `dialog` plugin does.
          await Mount.settled(context.session)
          // Without an authorization, the instance can keep the expired session, which shows a
          // sign-in.
          const current = context.session.get()
          if (current && !Session.expired(current)) return
          extend({ session })
        },
        () => extend(),
      )
      return {}
    },
    // A sign-out or another user's sign-in cancels pre-load and loaded sign-ins in progress.
    hooks: {
      afterSignIn(context, session) {
        const subject = Session.subject(session)
        // A sign-out since the commit ended the session, so its hook cancels no later sign-in.
        if (Session.same(context.session.get(), session))
          for (const entry of waiting)
            if (entry.overtaken)
              entry.send({ subject, type: 'session.signedIn' })
        return loaded_plugin?.hooks?.afterSignIn?.(context, session)
      },
      afterSignOut(context) {
        cancelOvertaken()
        return loaded_plugin?.hooks?.afterSignOut?.(context)
      },
      beforeSignOut(context) {
        if ([...waiting].some((entry) => entry.overtaken !== undefined))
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

/** A pre-load dialog authorization actor paired with its optional session change check. */
type Pending = {
  /** Monotonic call ID assigned when the authorization started. */
  call: number
  /** Fails the pre-load actor with `error` when deferred validation rejects after chunk load. */
  fail?: ((error: unknown) => void) | undefined
  /** Returns whether a sign-out overtook this sign-in. Absent for `signMessage`. */
  overtaken?: (() => boolean) | undefined
  /** Returns whether this deferred entry is still active and eligible to replace earlier calls. */
  ready?: (() => boolean) | undefined
  /** Sends an event to the pre-load actor while it is still active. */
  send: (event: machines.signIn.Event) => void
  /** Runs full post-load validation before a deferred sign-in replaces earlier calls. */
  validate?: (() => void) | undefined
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
 * Returns whether `accessKey` needs the loaded chunk's token list or ABI selector lookup before a
 * cold sign-in may replace an earlier in-flight call.
 */
function needsFullValidation(accessKey: Permissions) {
  if (
    accessKey.limits?.some(
      (entry) =>
        typeof entry.limit === 'string' ||
        !Address.validate(entry.token, { strict: false }),
    )
  )
    return true
  if (
    Array.isArray(accessKey.scopes) &&
    accessKey.scopes.some(
      (scope) =>
        typeof scope.selector === 'string' && !scope.selector.startsWith('0x'),
    )
  )
    return true
  // `Request.permissions` refuses a scope on a listed token that the limits leave out, and only the
  // loaded chunk holds the token list.
  const limits = accessKey.limits
  if (
    limits &&
    Array.isArray(accessKey.scopes) &&
    accessKey.scopes.some(
      (scope) =>
        Address.validate(scope.address, { strict: false }) &&
        !limits.some(
          (entry) => entry.token.toLowerCase() === scope.address.toLowerCase(),
        ),
    )
  )
    return true
  return false
}

/**
 * Returns whether the dialog's redirect URI shares the page's origin, matching the check that
 * `Actions.dialog.authorize` runs before replacing an in-flight sign-in.
 */
function sameOrigin(config: Plugin.Context['config']) {
  const redirectUri = config.redirectUri ?? `${window.location.origin}/`
  try {
    return new URL(redirectUri).origin === window.location.origin
  } catch {
    return false
  }
}

/**
 * Returns whether every valid address in `values` is non-zero and unique, matching the recipient
 * and spender checks of `Request.permissions`.
 */
function validAddresses(values: readonly string[]) {
  const seen = new Set<string>()
  for (const value of values) {
    if (!Address.validate(value, { strict: false })) continue
    const address = value.toLowerCase()
    if (address === zeroAddress || seen.has(address)) return false
    seen.add(address)
  }
  return true
}

/**
 * Returns whether `funding` passes the checks of `Request.fundingParameters` without pulling
 * `Request` and `viem` into the initial bundle.
 */
function validFunding(funding: Funding.Funding | undefined) {
  if (!funding) return true
  if (
    typeof funding.amount !== 'string' ||
    !fundingAmount.test(funding.amount) ||
    /^0(?:\.0*)?$/.test(funding.amount)
  )
    return false
  if (
    funding.currency !== undefined &&
    (typeof funding.currency !== 'string' ||
      !/^[A-Z]{3}$/.test(funding.currency))
  )
    return false
  if (
    funding.token !== undefined &&
    (typeof funding.token !== 'string' ||
      funding.token.length === 0 ||
      funding.token.length > 64)
  )
    return false
  return true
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
 * Returns whether `accessKey` passes the `viem`-free checks of `Permissions.resolve`,
 * `Request.permissions`, and `Bounds.refusal`, so invalid cold sign-in options do not cancel an
 * in-flight sign-in or flash a blank popup while the dialog chunk loads.
 */
function validPermissions(accessKey: Permissions) {
  // The loaded chunk throws the refusal of `Bounds.refusal`, whose messages stay out of the initial
  // bundle.
  if (accessKey.limits == null || accessKey.scopes === 'any') return false
  if (accessKey.expiry === false || accessKey.expiry === 0) return false
  if (accessKey.expiry !== undefined) {
    const resolved = (() => {
      if (typeof accessKey.expiry === 'number') return accessKey.expiry
      if (typeof accessKey.expiry !== 'string') return undefined
      const match = /^(\d+)(d|h|m|s|w)$/.exec(accessKey.expiry)
      if (!match) return undefined
      return (
        Math.floor(Date.now() / 1000) +
        Number(match[1]) * durationUnits[match[2] as keyof typeof durationUnits]
      )
    })()
    if (
      resolved === undefined ||
      !Number.isSafeInteger(resolved) ||
      resolved >= millisecondExpiry ||
      (resolved !== 0 && resolved <= Date.now() / 1000)
    )
      return false
  }
  if (accessKey.limits !== undefined) {
    if (accessKey.limits.length === 0) return false
    const seen = new Set<string>()
    for (const entry of accessKey.limits) {
      if (typeof entry.limit === 'bigint') {
        if (entry.limit < 0n || entry.limit > Solidity.maxUint256) return false
      } else if (typeof entry.limit === 'string') {
        if (!/^(\d+\.?\d*|\.\d+)$/.test(entry.limit)) return false
        // TIP-20 tokens use six decimals, so check the same base units as the loaded plugin.
        if (Value.from(entry.limit, 6) > Solidity.maxUint256) return false
      } else {
        return false
      }
      if (entry.period !== undefined) {
        const seconds = (() => {
          if (typeof entry.period === 'number') return entry.period
          if (typeof entry.period !== 'string') return undefined
          const match = /^(\d+)(d|h|m|s|w)$/.exec(entry.period)
          if (!match) return undefined
          return (
            Number(match[1]) *
            durationUnits[match[2] as keyof typeof durationUnits]
          )
        })()
        if (
          seconds === undefined ||
          !Number.isSafeInteger(seconds) ||
          seconds < 0
        )
          return false
      }
      if (typeof entry.token !== 'string') return false
      const token = entry.token.toLowerCase()
      if (seen.has(token)) return false
      seen.add(token)
      if (
        accessKey.scopes === undefined &&
        entry.spenders &&
        !validAddresses(entry.spenders)
      )
        return false
    }
  }
  if (Array.isArray(accessKey.scopes)) {
    if (accessKey.scopes.length === 0) return false
    const rules = new Map<string, Set<string | undefined>>()
    for (const scope of accessKey.scopes) {
      if (scope.recipients && !validAddresses(scope.recipients)) return false
      // The loaded chunk parses a signature. A selector holds 4 bytes.
      if (
        typeof scope.selector === 'string' &&
        scope.selector.startsWith('0x') &&
        !/^0x[0-9a-f]{8}$/i.test(scope.selector)
      )
        return false
      if (!Address.validate(scope.address, { strict: false })) continue
      const key = scope.address.toLowerCase()
      const call =
        typeof scope.selector === 'string'
          ? scope.selector.toLowerCase()
          : undefined
      const named = rules.get(key)
      if (
        named &&
        (call === undefined || named.has(undefined) || named.has(call))
      )
        return false
      rules.set(key, (named ?? new Set()).add(call))
    }
  }
  return true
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
