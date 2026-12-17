import type { Chain, Transport } from 'viem'
import * as DefaultAccounts from '../internal/DefaultAccounts.js'
import * as DefaultDialog from '../internal/DefaultDialog.js'
import * as Plugin from '../Plugin.js'
import { pluginOptions, viem } from '../plugins/viem.js'
import {
  type Base,
  connector,
  controller,
  defaultSignInIds,
} from './Connector.js'

/**
 * Returns a Tempo ID controller, from `accounts/tempo-id`: a connection over a Tempo ID instance,
 * with no framework. The instance's session is the connection. A sign-in connects, and a sign-out
 * disconnects. A framework adapter, such as wagmi's `tempoId` connector, maps its methods and
 * events to the framework's own.
 *
 * Without `instance`, the controller takes the options of `Accounts.create` but `account` and
 * `chain`. It creates the instance on first use, from `options` and the controller's chain, and
 * adds the `viem` plugin over `chains` and `transports`. A `viem` plugin in `plugins`, such as
 * `viem({ feeToken })`, gives its other options to that plugin. In a browser, the controller
 * creates the instance at once, so the dialog's frame preloads. The controller's chain is the
 * chain of `chainId`, or the first of `chains`.
 *
 * With `instance`, the controller connects that instance, which holds the `viem` plugin, such as
 * the app's own instance. The instance's configured chain is one of `chains`.
 *
 * `connect` returns the session's account with no sign-in when the instance holds a session and the
 * call names no `accessKey`. Otherwise it runs `signIn`, or the `signIn` of the first plugin that
 * signs in without input: `device`, `dialog`, `passkey`, or `redirect`. An instance without a
 * sign-in plugin holds `dialog`. `restore` connects a saved session with no sign-in, as wagmi's
 * `reconnect` does.
 *
 * A session that the instance itself sets, such as a sign-in outside `connect`, emits `connect`
 * when `shouldConnect` returns `true`. Without `shouldConnect`, it always does.
 *
 * @throws {ChainNotConfiguredError} When `chainId`, or the instance's chain, is not one of `chains`.
 * @throws {Error} With `instance`, when `Accounts.create` did not return it.
 *
 * @example
 * ```ts
 * import { TempoId } from 'accounts/tempo-id'
 * import { http } from 'viem'
 * import { tempo } from 'viem/tempo/chains'
 *
 * const tempoId = TempoId.create({
 *   accessKey: { expiry: '1d', limits: [{ limit: '10', token: 'ousd' }] },
 *   chains: [tempo],
 *   transports: { [tempo.id]: http() },
 * })
 *
 * tempoId.subscribe((event) => {
 *   if (event.type === 'disconnect') console.log('Signed out')
 * })
 *
 * const { accounts } = (await tempoId.restore()) ?? (await tempoId.connect())
 * const client = await tempoId.getClient()
 * ```
 */
export function create<const plugins extends readonly Plugin.Option[] = []>(
  options: create.Options<plugins>,
): create.ReturnType<plugins>
export function create<const instance extends create.Instance>(
  options: create.InstanceOptions<instance>,
): create.ReturnType
export function create(
  options: create.Options | create.InstanceOptions,
): create.ReturnType {
  const { chains, shouldConnect = () => true, transports } = options
  const config = { chains, shouldConnect, transports }

  if ('instance' in options && options.instance) {
    const instance = options.instance as unknown as Base
    return controller(
      {
        chainId: instance.config.chainId,
        create: () => instance,
        defaultSignIn: Object.keys(instance).find((key) =>
          defaultSignInIds.has(key),
        ),
        eager: true,
      },
      config,
    )
  }

  const {
    chainId,
    chains: _chains,
    plugins: entries = [],
    shouldConnect: _shouldConnect,
    transports: _transports,
    ...rest
  } = options as create.Options
  // An app's own `viem` plugin, such as one with a `feeToken`, gives its options to the
  // controller's, which takes `chains` and `transports` in their place.
  const flattened = Plugin.flatten(entries)
  const own = flattened.find((plugin) => plugin.id === 'viem') as
    | { [pluginOptions]?: viem.Options | viem.Resolver | undefined }
    | undefined
  const others = flattened.filter((plugin) => plugin !== own)

  // The first plugin that signs in without input signs in at `connect`. An instance without a
  // sign-in plugin holds `dialog`. Plugins such as `email` and `backend` take input, so they need
  // `signIn`.
  const ids = flattened.map((plugin) => plugin.id)
  const defaultSignIn =
    ids.find((id) => defaultSignInIds.has(id)) ??
    (ids.some((id) => DefaultDialog.signInIds.has(id)) ? undefined : 'dialog')

  return controller(
    {
      chainId,
      create: (current) =>
        DefaultAccounts.create({
          ...rest,
          chain: current.id,
          // The instance switches only among `chains`.
          chains: chains.map((entry) => entry.id),
          plugins: [
            others,
            viem((id) => {
              const options = own?.[pluginOptions]
              const base = (() => {
                if (typeof options === 'function') return options(id)
                // The object form names one chain: its `chain`, or the controller's chain. Other
                // chains keep their own RPC and pay their own fees, as the viem plugin's own
                // clients do.
                const target = options?.chain?.id ?? current.id
                if (!options || id === target) return options
                const {
                  relay: _relay,
                  transport: _transport,
                  ...other
                } = options
                return other
              })()
              const transport = transports?.[id]
              const chain = chains.find((entry) => entry.id === id)
              return {
                ...base,
                ...(chain ? { chain } : {}),
                ...(transport ? { transport } : {}),
              }
            }),
          ],
        }) as unknown as Base,
      defaultSignIn,
    },
    config,
  )
}

export declare namespace create {
  /** The options of every controller. */
  type BaseOptions = {
    /** The chains that the instance switches among, such as wagmi config's `chains`. */
    chains: readonly [Chain, ...Chain[]]
    /**
     * Returns whether a session that the instance itself sets, such as a sign-in in another
     * component, emits `connect`. wagmi's adapter returns `false` while another wallet holds the
     * current connection. A rejection counts as `true`. Defaults to a function that returns `true`.
     */
    shouldConnect?: (() => boolean | Promise<boolean>) | undefined
    /** The transport of each chain, which the instance's Viem client uses. Defaults to `http()`. */
    transports?: Readonly<Record<number, Transport>> | undefined
  }

  /** An instance that `Accounts.create` returned with the `viem` plugin, as a controller reads it. */
  type Instance = {
    readonly config: { readonly chainId: number }
    readonly viem: unknown
  }

  /** The options of a controller over an existing instance. */
  type InstanceOptions<instance extends Instance = Instance> = BaseOptions & {
    /**
     * The instance to connect, which `Accounts.create` returned with the `viem` plugin. The
     * instance's own `viem` plugin serves its clients, so `transports` applies to none.
     */
    instance: instance
  }

  /** The options of a controller that creates its instance. */
  type Options<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = BaseOptions &
    Omit<connector.Options<plugins>, 'chains'> & { instance?: undefined }

  type ReturnType<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = connector.Controller<plugins>
}

/** A Tempo ID controller, which {@link create} returns. */
export type TempoId<
  plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
> = connector.Controller<plugins>

/** A connection event of a controller: `accountsChanged`, `chainChanged`, `connect`, or `disconnect`. */
export type Event = connector.Event

/** The instance of a controller, with the `viem` plugin. */
export type Instance<
  plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
> = connector.Instance<plugins>

/** The EIP-1193 provider that a controller's `getProvider` returns. */
export type Provider = connector.Provider
