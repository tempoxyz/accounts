/**
 * The entry for wagmi: `tempoId`, a connector whose wallet is a Tempo ID instance, and `wagmi`, a
 * plugin that adds `accounts.wagmi`, a config whose connector is the app's own instance. The
 * instance's session is the connection, and its Viem client signs: the access key signs
 * transactions, messages, and typed data. The account's owner signs messages and typed data for a
 * session without an access key.
 *
 * @example
 * ```ts
 * import { createConfig, http } from '@wagmi/core'
 * import { tempoId, wagmi } from 'accounts/wagmi'
 * import { tempo } from 'viem/tempo/chains'
 *
 * const config = createConfig({
 *   chains: [tempo],
 *   // An origin's client ID is a third-party app's, whose connection needs an access key.
 *   connectors: [
 *     tempoId({ accessKey: { expiry: '1d', limits: [{ limit: '10', token: 'ousd' }] } }),
 *   ],
 *   transports: { [tempo.id]: http() },
 * })
 *
 * // Or the config of the app's own instance.
 * const instance = Accounts.create({ plugins: [viem(), wagmi()] })
 * instance.wagmi
 * ```
 * @module
 */
import {
  type CreateConfigParameters,
  type CreateConnectorFn,
  createConfig,
  createConnector,
} from '@wagmi/core'
import type * as Core from '@wagmi/core'
import { Address } from 'ox'
import type { Chain, Transport } from 'viem'
import type * as Accounts from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import { settings, viem } from '../plugins/viem.js'
import { type connector, SignInIncompleteError } from '../tempo-id/Connector.js'
import * as TempoId from '../tempo-id/TempoId.js'

export {
  AccountUnavailableError,
  ChainNotConfiguredError,
  machines,
  SignInIncompleteError,
  SignInRequiredError,
  StoreRequiredError,
} from '../tempo-id/Connector.js'

/** The config that wagmi's `createConfig` passes to each connector. */
type ConnectorConfig = Parameters<CreateConnectorFn>[0]

/**
 * Returns a [wagmi](https://wagmi.sh) connector, from `accounts/wagmi`, whose wallet is a Tempo ID
 * instance. It adapts the controller of `TempoId.create`, from `accounts/tempo-id`, to wagmi. The instance's session is the connection: a sign-in connects, and a sign-out
 * disconnects. The connector imports nothing from `@wagmi/core`: it reads the config that wagmi
 * passes to it, as the config names it. `accounts/wagmi` and wagmi's own entries, such
 * as `wagmi/tempo`, export the same connector.
 *
 * The connector takes the options of `Accounts.create` but `account` and `chain`, since a
 * connection needs the address of a Tempo Account. It creates the instance on
 * first use, with `Accounts.create`, from `options` and the connector's chain, and adds the `viem`
 * plugin over the config's `chains` and `transports`. A `viem` plugin in `plugins`, such as
 * `viem({ feeToken })`, gives its other options to that plugin. In a browser, the instance is
 * created as the config is, so the dialog's frame preloads on a page without a session. The
 * connector's chain is the config's chain of `chainId`, or the config's first chain.
 *
 * With a session and without `accessKey`, `connect` returns the session's account, with no sign-in.
 * Otherwise it runs `signIn`, or the `signIn` of the first plugin of `plugins` that signs in without
 * input: `device`, `dialog`, `passkey`, or `redirect`. An instance without a sign-in plugin holds
 * `dialog`. The `email` and `backend` plugins take input, so they need `signIn`. Outside a page,
 * `dialog` has no page to show, so a `connect` without `signIn` or another such plugin throws
 * {@link SignInRequiredError} and sends no request. Outside a browser
 * without `store`, the instance holds no session, so a sign-in throws {@link StoreRequiredError} and
 * sends no request. Outside a page, `connect` and wagmi's `reconnect` read the store again, so a
 * session that another instance saved to a shared store since, such as another process's, connects
 * with no sign-in. A `local` store with `connect`, such as `Store.memory`, tells the instance of
 * each change, so they read it no more. A session without an access key receives the Tempo Account
 * that Tempo ID selects for the app, as `accounts.account.get` returns it.
 *
 * On a page of a first-party app, wagmi's `reconnect` renews a Tempo ID session whose access key
 * expired. It calls `accounts.authorize` with no sign-in, for the same account and limits. If
 * several tabs on the store reconnect at once, one tab renews, and the others connect its session.
 *
 * If the renewal fails, such as without a Tempo ID session in the browser, wagmi stays
 * disconnected. A local session, a guest session, or a session without an access key never
 * renews. A page without a stored session sends no request.
 *
 * wagmi's actions use the instance's Viem client, so they sign as the `viem` plugin does. The
 * access key signs transactions, messages, and typed data. The account's owner signs messages and
 * typed data for a session without an access key. The client's account throws
 * `Accounts.AccessKeyRequiredError` for a transaction of a session without an access key, as the
 * `viem` plugin lists. A call that names the connected account by address as `account`, such as
 * `sendTransaction(config, { account: address, … })`, signs as a call without `account` does. A
 * call that names another account keeps it.
 *
 * On a page, a transaction that the node refuses for a low balance, a spent limit, or an access key
 * that the chain does not hold retries through wagmi's actions too. The `retry` option of the
 * `viem` plugin describes the retry.
 *
 * A session that another tab or instance saves connects wagmi at the next `connect` or
 * `reconnect`, since wagmi's storage holds the connection of the tab that wrote it last. If the
 * session's end or an expiry ended the connector's connection in this tab, the next session connects
 * at once, unless wagmi's storage names another wallet. Another tab's later write of that storage can
 * name this connector over a wallet that this tab connected after the end.
 *
 * `disconnect` signs the user out with `accounts.signOut`. A sign-out through the instance itself
 * disconnects wagmi too. Overlapping calls that end one connection emit one connector
 * `disconnect` event. If the sign-out rejects, such as for a revocation with status 0, 429, or
 * 5xx, the session still ends, and the provider emits `disconnect`. wagmi stays connected, so its
 * next `disconnect` revokes the refresh token. If that revocation receives no answer either, the
 * `disconnect` rejects too, and wagmi stays connected. A sign-out or a sign-in through the
 * instance itself ends that connection too.
 *
 * @throws {ChainNotConfiguredError} From `createConfig`, when `chainId` names no chain of the
 *   config's `chains`.
 * @throws {StoreRequiredError} From `connect`, before a sign-in outside a browser without `store`.
 * @throws {SignInRequiredError} From `connect`, before a sign-in without `signIn`, when no plugin
 *   signs in without input here, such as `dialog` outside a page.
 *
 * @example
 * ```ts
 * import { connect, createConfig, http, signMessage } from '@wagmi/core'
 * import { passkey, viem } from 'accounts/plugins'
 * import { tempoId } from 'accounts/wagmi'
 * import { Addresses } from 'viem/tempo'
 * import { tempo, tempoDevnet } from 'viem/tempo/chains'
 *
 * const config = createConfig({
 *   chains: [tempo, tempoDevnet],
 *   connectors: [
 *     tempoId({
 *       accessKey: () => ({
 *         expiry: '1d',
 *         limits: [{ limit: '10', token: 'ousd' }],
 *       }),
 *       chainId: tempoDevnet.id,
 *       plugins: [passkey(), viem({ feeToken: Addresses.ousd })],
 *     }),
 *   ],
 *   transports: { [tempo.id]: http(), [tempoDevnet.id]: http() },
 * })
 *
 * const { accounts } = await connect(config, {
 *   connector: config.connectors[0]!,
 * })
 * const signature = await signMessage(config, { message: 'hi' })
 * ```
 */
export function tempoId<const plugins extends readonly Plugin.Option[] = []>(
  options: tempoId.Options<plugins> = {},
): CreateConnectorFn<tempoId.Provider, tempoId.Properties<plugins>> {
  return adapt<plugins>((config) =>
    TempoId.create<plugins>({
      ...options,
      chains: config.chains,
      shouldConnect: () => chosen(config),
      transports: config.transports,
    }),
  )
}

export declare namespace tempoId {
  type ConnectParameters<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
    withCapabilities extends boolean = false,
  > = connector.ConnectParameters<plugins, withCapabilities>
  type ConnectReturnType<withCapabilities extends boolean = false> =
    connector.ConnectReturnType<withCapabilities>
  type Instance<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = connector.Instance<plugins>
  type Options<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = Omit<connector.Options<plugins>, 'chains'>
  type Properties<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = connector.Properties<plugins>
  type Provider = connector.Provider
}

/**
 * Returns a wagmi connector over the controller that `create` returns for wagmi's config. The
 * controller's events become wagmi's, and wagmi's `reconnect` becomes the controller's `restore`.
 */
function adapt<const plugins extends readonly Plugin.Option[]>(
  create: (config: ConnectorConfig) => TempoId.TempoId<plugins>,
): CreateConnectorFn<tempoId.Provider, tempoId.Properties<plugins>> {
  return createConnector<tempoId.Provider, tempoId.Properties<plugins>>(
    (config) => {
      const controller = create(config)
      // wagmi's `reconnect` calls `isAuthorized`, then `connect` with `isReconnecting`. The
      // controller's `restore` does both, so `connect` takes the result of `isAuthorized`.
      let restoring: ReturnType<typeof controller.restore> | undefined

      controller.subscribe((event) => {
        if (event.type === 'accountsChanged')
          return config.emitter.emit('change', { accounts: event.accounts })
        if (event.type === 'chainChanged')
          return config.emitter.emit('change', { chainId: event.chainId })
        if (event.type === 'connect')
          return config.emitter.emit('connect', {
            accounts: event.accounts,
            chainId: event.chainId,
          })
        emitDisconnect(config.emitter)
      })

      return {
        async connect(parameters = {}) {
          const { isReconnecting, withCapabilities, ...rest } = parameters
          const pending = restoring
          restoring = undefined
          const result = await (async () => {
            if (!isReconnecting) return controller.connect(rest)
            const restored = await (pending ?? controller.restore())
            if (!restored) throw new SignInIncompleteError()
            return restored
          })()
          return {
            accounts: withCapabilities
              ? result.accounts.map((address) => ({
                  address,
                  capabilities: {},
                }))
              : result.accounts,
            chainId: result.chainId,
          } as never
        },
        disconnect: () => controller.disconnect(),
        getAccounts: () => controller.getAccounts(),
        getChainId: () => controller.getChainId(),
        getClient: (parameters) => controller.getClient(parameters),
        getInstance: () => controller.getInstance(),
        getProvider: (parameters) => controller.getProvider(parameters),
        id: 'tempoId',
        async isAuthorized() {
          const pending = controller.restore()
          restoring = pending
          try {
            return (await pending) !== undefined
          } catch (error) {
            if (restoring === pending) restoring = undefined
            throw error
          }
        },
        name: 'Tempo ID',
        onAccountsChanged(accounts) {
          if (accounts.length === 0) return emitDisconnect(config.emitter)
          config.emitter.emit('change', {
            accounts: accounts.map((account) => Address.checksum(account)),
          })
        },
        onChainChanged(chainId) {
          config.emitter.emit('change', { chainId: Number(chainId) })
        },
        onDisconnect: () => emitDisconnect(config.emitter),
        switchChain: (parameters) => controller.switchChain(parameters),
        type: 'tempoId',
      }
    },
  )
}

/**
 * Returns whether a session that the instance itself sets connects wagmi: wagmi's storage names no
 * current connection, or names this connector's. Without storage, the connector cannot read
 * wagmi's current connection, so it connects nothing, never over another wallet.
 */
async function chosen(config: ConnectorConfig) {
  if (!config.storage) return false
  const store = (await (
    config.storage as { getItem(key: string): unknown }
  ).getItem('store')) as
    | {
        state?: {
          connections?: Map<string, { connector?: { id?: string } }>
          current?: string | null
        }
      }
    | null
    | undefined
  const current = store?.state?.current
  const holder = current
    ? store?.state?.connections?.get?.(current)?.connector?.id
    : undefined
  return !holder || holder === 'tempoId'
}

/**
 * Delivers wagmi's disconnect in registration order before surfacing the first listener error.
 * EventEmitter3's public listener list omits the receiver and one-shot flag. Read its records at
 * dispatch, since a composed connector can register listeners before this factory even runs.
 */
function emitDisconnect(emitter: ConnectorConfig['emitter']) {
  type Listener = {
    context: unknown
    fn: (event: { uid: string }) => void
    once: boolean
  }
  const source = (emitter as unknown as { _emitter?: unknown })._emitter as
    | {
        _events?: { disconnect?: Listener | Listener[] }
        removeListener(
          event: string,
          fn: Listener['fn'],
          context: undefined,
          once: boolean,
        ): unknown
      }
    | undefined
  const records = source?._events?.disconnect
  if (!records) return emitter.emit('disconnect')

  // Additions and removals during delivery affect the next event, not this snapshot.
  const listeners = Array.isArray(records) ? records.slice() : [records]
  const event = { uid: emitter.uid }
  const errors: unknown[] = []
  for (const listener of listeners) {
    if (listener.once)
      source.removeListener('disconnect', listener.fn, undefined, true)
    try {
      listener.fn.call(listener.context, event)
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw errors[0]
}

/**
 * Returns the plugin of the wagmi config, from `accounts/wagmi`: `accounts.wagmi`, a
 * [wagmi](https://wagmi.sh) config whose one connector is the instance itself. The config holds
 * Tempo's chains and the instance's chain, each from the options of the `viem` plugin, with the
 * instance's chain first. Without a `viem` plugin in `plugins`, it adds the Viem client itself, as
 * `viem()` does, so the instance holds `accounts.viem` and its actions, and `accounts.pay` sends
 * with the session's access key. An app that needs other
 * options of the client, such as a `feeToken`, passes `viem({ … })` beside it. `@wagmi/core` is an
 * optional peer dependency of `accounts`, so an app with wagmi installs it beside the package.
 *
 * `accounts.wagmi({ … })` returns a config with overrides, such as `ssr` or more connectors.
 * Without `connectors`, the config holds only Tempo ID.
 *
 * The connector is the one that {@link tempoId} returns, over the app's own instance. `connect`
 * signs in with the first plugin that signs in without input, and `disconnect` signs out. A sign-in
 * or sign-out through the instance connects or disconnects wagmi. The connector throws the errors
 * of {@link tempoId}.
 *
 * @throws {Error} From `Accounts.create`, when the instance's `chainId` is not a Tempo chain and
 *   the Viem client's options name no `chain` of that ID.
 *
 * @example
 * ```tsx
 * import { Accounts } from 'accounts'
 * import { passkey } from 'accounts/plugins'
 * import { wagmi } from 'accounts/wagmi'
 * import { WagmiProvider } from 'wagmi'
 *
 * const accounts = Accounts.create({
 *   accessKey,
 *   plugins: [passkey(), wagmi()],
 * })
 *
 * function App() {
 *   return <WagmiProvider config={accounts.wagmi}>…</WagmiProvider>
 * }
 * ```
 */
export function wagmi(options: wagmi.Options = {}) {
  // The `viem` plugin that the plugin adds to each instance without one. Its `pay` hook sends the
  // instance's payments with the access key, as the hook of a `viem` plugin in `plugins` does.
  const viems = new WeakMap<Plugin.Context, ReturnType<typeof viem>>()

  return Plugin.from({
    extend(instance: Accounts.Accounts, context: Plugin.Context) {
      // The instance's `viem` plugin, or one of the plugin's own, whose members the plugin adds.
      const held = (instance as unknown as { viem?: viem.Namespace }).viem
      const added = held ? undefined : viem()
      if (added) viems.set(context, added)
      const client = held ?? (added!.actions!(context) as viem.Namespace)
      const { chains, transport } = client[
        settings as never
      ] as unknown as viem.Settings
      const { chainId } = instance.config
      const chain = chains.find((entry) => entry.id === chainId)
      if (!chain)
        throw new Error(
          `Invalid chain: ${chainId} is not a Tempo chain, and the viem plugin's options name no \`chain\`. Return its definition as \`chain\`.`,
        )
      // The connector's chain is the config's first. The instance's namespaces come in the order
      // of `plugins`, so the first namespace that signs in without input signs in at `connect`.
      const ordered = [
        chain,
        ...chains.filter((entry) => entry.id !== chainId),
      ] as const satisfies readonly [Chain, ...Chain[]]
      // The default config and each config of overrides hold a controller over the instance, which
      // shares the instance's account reads.
      const connect = adapt((config) =>
        TempoId.create({
          chains: config.chains,
          // The plugin adds the `viem` plugin's members once `extend` returns, and the controller
          // reads them only at first use.
          instance: instance as Accounts.Accounts & { viem: viem.Namespace },
          shouldConnect: () => chosen(config),
        }),
      )

      /** Returns a new config with `overrides` over the plugin's options. */
      function create(overrides: wagmi.Overrides = {}): wagmi.Config {
        const { connectors = [], ...rest } = { ...options, ...overrides }
        return createConfig({
          multiInjectedProviderDiscovery: false,
          ...rest,
          chains: ordered,
          connectors: [connect, ...connectors],
          transports: Object.fromEntries(
            ordered.map((entry) => [entry.id, transport(entry.id)]),
          ),
        })
      }

      // A read of a member goes to the default config, so a page's provider and its actions share
      // one config. A call returns a new config with its overrides. wagmi's storage hydrates the
      // config asynchronously, and a provider that mounts in the task of the config's creation
      // reconnects before it, without the stored connection. The plugin creates the default config
      // with the instance, so a provider that mounts in a later task shows the stored connection.
      const config = create()
      const call = (overrides?: wagmi.Overrides) =>
        overrides ? create(overrides) : config
      const namespace = new Proxy(call, {
        apply: (_, __, args: [wagmi.Overrides?]) => call(args[0]),
        get: (_, key) => Reflect.get(config, key),
        getOwnPropertyDescriptor(_, key) {
          const descriptor = Reflect.getOwnPropertyDescriptor(config, key)
          return descriptor && { ...descriptor, configurable: true }
        },
        has: (_, key) => Reflect.has(config, key),
        ownKeys: () => Reflect.ownKeys(config),
      }) as unknown as wagmi.Namespace
      const members = { wagmi: namespace } as wagmi.Members
      if (!added) return members
      // The viem plugin's members read the client at each use, so they stay getters.
      return Object.defineProperties(
        Object.assign(members, { viem: client }),
        Object.getOwnPropertyDescriptors(
          added.extend!(
            Object.defineProperty(Object.create(instance), 'viem', {
              configurable: true,
              enumerable: true,
              value: client,
            }) as never,
            context,
          ),
        ),
      )
    },
    hooks: {
      pay: (context, payment) =>
        viems.get(context)?.hooks?.pay?.(context, payment),
    },
    id: 'wagmi',
  })
}

export declare namespace wagmi {
  /** A config of the plugin, whose first connector is the instance's. */
  type Config = Core.Config<
    readonly [Chain, ...Chain[]],
    Record<number, Transport>,
    readonly [
      CreateConnectorFn<tempoId.Provider, tempoId.Properties>,
      ...CreateConnectorFn[],
    ]
  >

  /**
   * The members that the plugin adds to the instance: `wagmi`, and the `viem` plugin's members when
   * `plugins` holds no `viem` plugin.
   */
  type Members = {
    /**
     * The default config, which a call configures. The plugin creates the default config with the
     * instance. wagmi's storage then hydrates it before a provider mounts in a later task.
     *
     * Each read returns the same config. A call without overrides returns the default config. A call
     * with overrides returns a new config, whose connector is a new connector over the same instance.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     * import { wagmi } from 'accounts/wagmi'
     *
     * const accounts = Accounts.create({ plugins: [wagmi()] })
     *
     * const config = accounts.wagmi({ ssr: true })
     * ```
     */
    wagmi: Namespace
    /** The Viem client, as the `viem` plugin adds it. */
    viem: viem.Namespace
  } & viem.Actions

  /** `accounts.wagmi`: the default config, which a call configures. */
  type Namespace = Config & ((overrides?: Overrides) => Config)

  /**
   * The plugin's options, which set the default config. `ssr`, `storage`, and `syncConnectedChain`
   * are as wagmi's `createConfig` takes them, with wagmi's defaults.
   *
   * `multiInjectedProviderDiscovery` is whether the config adds a connector for each wallet that
   * announces itself on the page. It defaults to `false`, which leaves them out.
   */
  type Options = Omit<
    CreateConfigParameters<
      readonly [Chain, ...Chain[]],
      Record<number, Transport>
    >,
    'chains' | 'client' | 'connectors' | 'transports'
  > & {
    /** The connectors after the instance's, such as injected wallets. Defaults to none. */
    connectors?: readonly CreateConnectorFn[] | undefined
  }

  /**
   * The overrides of a config, for one call, over the plugin's options. Their `connectors` replace
   * the plugin's.
   */
  type Overrides = Options
}
