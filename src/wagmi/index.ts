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
} from '@wagmi/core'
import type * as Core from '@wagmi/core'
import type { Chain, Transport } from 'viem'
import type * as Accounts from '../Accounts.js'
import {
  type Base,
  connector,
  defaultSignInIds,
  type tempoId,
} from '../connector/Connector.js'
import * as Plugin from '../Plugin.js'
import { settings, viem } from '../plugins/viem.js'

export {
  AccountUnavailableError,
  ChainNotConfiguredError,
  machines,
  SignInIncompleteError,
  SignInRequiredError,
  StoreRequiredError,
  tempoId,
} from '../connector/Connector.js'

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
  // The sign-out hooks of each instance's connectors, one for each config that the plugin creates.
  const signOuts = new WeakMap<Plugin.Context, Set<() => void>>()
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
      const defaultSignIn = Object.keys(instance).find((key) =>
        defaultSignInIds.has(key),
      )
      const connect = connector({
        create(_config, _chain, hooks) {
          const held = signOuts.get(context) ?? new Set()
          held.add(hooks.afterSignOut)
          signOuts.set(context, held)
          return { context, instance: instance as Base }
        },
        defaultSignIn,
        eager: true,
        // The default config and each config of overrides hold a connector over the instance.
        reads: {
          pending: new WeakMap(),
          recovered: new WeakSet(),
          started: new WeakMap(),
        },
      })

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
      afterSignOut(context) {
        for (const fn of signOuts.get(context) ?? []) fn()
      },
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
