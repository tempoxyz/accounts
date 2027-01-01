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
import { Address, Bytes, Hash, Hex, Provider } from 'ox'
import { TransactionRequest } from 'ox/tempo'
import { type Chain, type Transport, UserRejectedRequestError } from 'viem'
import {
  type ActorRefFrom,
  assertEvent,
  assign,
  createActor,
  type SnapshotFrom,
  setup,
  waitFor,
} from 'xstate'
import * as Accounts from '../Accounts.js'
import * as AccessKeyMeta from '../internal/AccessKeyMeta.js'
import * as DefaultAccounts from '../internal/DefaultAccounts.js'
import * as DefaultStore from '../internal/DefaultStore.js'
import * as Api from '../internal/Api.js'
import * as Callback from '../internal/Callback.js'
import * as ClientId from '../internal/ClientId.js'
import * as Clock from '../internal/Clock.js'
import * as DefaultDialog from '../internal/DefaultDialog.js'
import * as GuestKey from '../internal/GuestKey.js'
import * as InternalSession from '../internal/Session.js'
import * as Signer from '../internal/Signer.js'
import * as SignIn from '../internal/SignIn.js'
import * as SiteStorage from '../internal/SiteStorage.js'
import { pay, pluginOptions, settings } from '../internal/ViemSettings.js'
import * as Plugin from '../Plugin.js'
import { viem } from '../plugins/viem.js'
import * as Session from '../Session.js'

/**
 * The connector's account has no address: the session holds no access key, and Tempo ID returned no Tempo
 * Account for the app on the connector's chain. The `connect` of {@link tempoId} throws it.
 */
export class AccountUnavailableError extends Error {
  override readonly name = 'wagmi.AccountUnavailableError'

  constructor() {
    super(
      'The session holds no access key, and Tempo ID returned no Tempo Account for the app on the chain. Sign in with `accessKey`, or on a page of a realm that creates accounts.',
    )
  }
}

/**
 * A connector whose `chainId` names no chain of the config's `chains`. `createConfig` throws it for
 * the `chainId` of {@link tempoId}, and the connector's `switchChain` and `connect` with `chainId`
 * throw it for such a chain. Add the chain to `chains`, or set `chainId` to one of them.
 */
export class ChainNotConfiguredError extends Error {
  override readonly name = 'wagmi.ChainNotConfiguredError'

  constructor(options: ChainNotConfiguredError.Options) {
    super(
      `Invalid chain: ${options.chainId} is not a chain of the config. Add the chain to the config's \`chains\`, or set \`chainId\` to one of them.`,
    )
  }
}

export declare namespace ChainNotConfiguredError {
  type Options = {
    /** The connector's `chainId`. */
    chainId: number
  }
}

/**
 * A sign-in that set no session, such as a redirect that left the page, or a dismissed browser. The
 * `connect` of {@link tempoId} throws it.
 */
export class SignInIncompleteError extends Error {
  override readonly name = 'wagmi.SignInIncompleteError'

  constructor() {
    super(
      'The sign-in set no session, such as a redirect that left the page, a dismissed browser, or the email step of a passkey. Complete the sign-in, then connect again.',
    )
  }
}

/**
 * A connection without `signIn` on an instance whose sign-in plugins each take input, such as an
 * emailed code, or, outside a page, whose sign-in plugin is `dialog`, which needs a page. The
 * `connect` of {@link tempoId} throws it before the sign-in, and sends no request. Pass `signIn`.
 */
export class SignInRequiredError extends Error {
  override readonly name = 'wagmi.SignInRequiredError'

  constructor() {
    super(
      'The connector has no sign-in plugin that signs in here without input: `email` and `backend` take input, and `dialog` needs a page. Pass `signIn` to `connect`, or add the `passkey`, `redirect`, or `device` plugin.',
    )
  }
}

/**
 * A connection that signs in on an instance without a session: outside a browser, without `store`.
 * The instance would drop the sign-in's tokens, so the `connect` of {@link tempoId} throws it before
 * the sign-in, and sends no request. Pass `store`, such as `Store.memory()`.
 */
export class StoreRequiredError extends Error {
  override readonly name = 'wagmi.StoreRequiredError'

  constructor() {
    super(
      'The instance holds no session outside a browser without `store`, so no sign-in connects. Pass `store`, such as `Store.memory()`.',
    )
  }
}

/**
 * Returns a [wagmi](https://wagmi.sh) connector, from `accounts/wagmi`, whose wallet is a Tempo ID
 * instance. The instance's session is the connection: a sign-in connects, and a sign-out
 * disconnects. `@wagmi/core` is an optional peer dependency of `accounts`, so an app with wagmi
 * installs it beside the package.
 *
 * The connector takes the options of `Accounts.create` but `account` and `chain`, since a
 * connection needs the address of a Tempo Account. It creates the instance on
 * first use, with `Accounts.create`, from `options` and the connector's chain, and adds the `viem`
 * plugin over the config's `chains` and `transports`. A `viem` plugin in `plugins`, such as
 * `viem({ feeToken })`, gives its other options to that plugin. In a browser, the instance is
 * created as the config is, so the dialog's frame preloads on a page without a session. The
 * connector starts on the config's chain of `chainId`, or the config's first chain. Without an
 * explicit `chainId`, `getClient` waits for the stored chain selection, as `getChainId` does.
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
 * A third-party app's session without an access key has no account, so `connect` signs in again over
 * it. Without an access key, `signIn`, or `guest`, a third-party app's `connect` throws
 * {@link AccountUnavailableError} before the sign-in, and sends no request.
 *
 * On a page of a first-party app, wagmi's `reconnect` renews a Tempo ID session whose access key
 * expired. It calls `accounts.authorize` with no sign-in, for the same account and limits. If
 * several tabs on the store reconnect at once, one tab renews, and the others connect its session.
 *
 * If the renewal fails, such as without a Tempo ID session in the browser or without a response
 * within 25 seconds, wagmi stays disconnected. A local session, a guest session, or a session
 * without an access key never renews. A page without a stored session sends no request.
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
 * disconnects wagmi too. Overlapping calls and a later `disconnect` emit no second event for the
 * ended connection of the owning config. If configs share a connector object, cleanup can emit
 * again for a listener that may belong to another config.
 *
 * If a sign-in through the instance completes during the sign-out of `disconnect`, its session
 * stays, and wagmi connects it once `disconnect` returns. Another wallet's connection stays current.
 * If wagmi's storage holds no state, such as the default storage outside a browser, or if `disconnect`
 * ran on a config that borrows another config's connector, `connect` connects the session.
 *
 * If the sign-out rejects, such as for a revocation with status 0, 429, or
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
  const { chainId, plugins: entries = [], ...rest } = options
  // An app's own `viem` plugin, such as one with a `feeToken`, gives its options to the connector's,
  // which takes the config's `chains` and `transports` in their place.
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

  return connector<plugins>({
    chainId,
    create(config, current, hooks) {
      let context: Plugin.Context | undefined
      const instance = DefaultAccounts.create({
        ...rest,
        chain: current.id,
        // The instance switches only among the config's chains, which wagmi serves.
        chains: config.chains.map((entry) => entry.id),
        plugins: [
          others,
          viem((chainId) => {
            const options = own?.[pluginOptions]
            const base = (() => {
              if (typeof options === 'function') return options(chainId)
              // The object form names one chain: its `chain`, or the connector's chain. Other chains
              // keep their own RPC and pay their own fees, as the viem plugin's own clients do.
              const target = options?.chain?.id ?? current.id
              if (!options || chainId === target) return options
              const { relay: _relay, transport: _transport, ...other } = options
              return other
            })()
            const transport = (
              config.transports as
                | Readonly<Record<number, Transport>>
                | undefined
            )?.[chainId]
            const chain = config.chains.find((entry) => entry.id === chainId)
            return {
              ...base,
              ...(chain ? { chain } : {}),
              ...(transport ? { transport } : {}),
            }
          }),
          // Holds the instance's context, through which a session without an access key receives its
          // account.
          Plugin.from({
            hooks: { afterSignOut: () => hooks.afterSignOut() },
            id: 'wagmi',
            setup(value) {
              context = value
            },
          }),
        ],
      }) as unknown as Base
      return { context: context!, instance }
    },
    defaultSignIn,
  })
}

export declare namespace tempoId {
  /** The parameters of the connector's `connect`, which wagmi's `connect` passes through. */
  type ConnectParameters<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
    withCapabilities extends boolean = false,
  > = {
    /**
     * The access key to request: what it may do, a function that returns it, or `false` for a
     * sign-in without an access key. With it, `connect` signs in again over a held session.
     * Defaults to the connector's `accessKey`.
     */
    accessKey?: SignIn.AccessKeyOption
    /**
     * The chain, one of the config's `chains`. With another chain than the instance's, `connect`
     * selects that chain first. Defaults to the instance's chain.
     */
    chainId?: number | undefined
    /** Whether wagmi restores an earlier connection, which never signs in. */
    isReconnecting?: boolean | undefined
    /**
     * Signs the user in on the instance, such as with `instance.passkey.signIn({ accessKey })`,
     * and receives the call's `accessKey`. Defaults to the `signIn` of the first plugin that signs
     * in without input.
     */
    signIn?:
      | ((
          instance: Instance<plugins>,
          parameters: {
            /** The call's `accessKey`. Absent, the instance's `accessKey` applies. */
            accessKey: SignIn.AccessKeyOption
          },
        ) => Promise<unknown>)
      | undefined
    /** Whether `accounts` holds objects with capabilities in place of addresses. */
    withCapabilities?: withCapabilities | boolean | undefined
  }

  /** The result of the connector's `connect`. */
  type ConnectReturnType<withCapabilities extends boolean = false> = {
    /** The session's account, with capabilities for `withCapabilities`. */
    accounts: withCapabilities extends true
      ? readonly {
          /** The account's address. */
          address: Address.Address
          /** Always empty. */
          capabilities: Record<string, unknown>
        }[]
      : readonly Address.Address[]
    /** The instance's chain. */
    chainId: number
  }

  /** The connector's instance, with the `viem` plugin. */
  type Instance<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = Accounts.Accounts<
    Plugin.Flatten<readonly [...plugins, ReturnType<typeof viem>]>
  >

  type Options<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = Omit<
    Accounts.create.Options<plugins>,
    'account' | 'chain' | 'chainId'
  > & {
    /**
     * The connector's chain, the instance's configured chain, which must be one of the config's
     * `chains`. The instance's access keys and wagmi's connection belong to it. Defaults to the
     * config's first chain.
     *
     * wagmi's `switchChain` selects another of the config's `chains` through the instance's
     * `switchChain`, and `getChainId` and wagmi's connection follow it. The instance saves the
     * selection, so a later load starts on it. The object form of a `viem` plugin in `plugins`
     * applies to the configured chain, unless it names a `chain`.
     */
    chainId?: number | undefined
  }

  /** The members that the connector adds to wagmi's. */
  type Properties<
    plugins extends readonly Plugin.Option[] = readonly Plugin.Option[],
  > = {
    /**
     * Returns the session's account and the instance's chain, and signs the user in first when the
     * instance holds no session, or with `accessKey`. wagmi's `connect` passes its parameters to
     * it, so an app passes `accessKey` and `signIn` to wagmi's `connect`.
     *
     * The read of the Tempo Account, for a session without an access key, sends the session's
     * access token. If the access token expires within 5 seconds, the read waits for the refresh
     * of `session.accessToken`. If Tempo ID refuses the live access token, the read refreshes the
     * tokens once, and reads again with the new access token. If Tempo ID also refuses the new
     * access token, the read throws that refusal, as does the refused read of any session in that
     * refresh token's rotation lineage for a minute, also in another instance on the store, such
     * as another tab. A later independent sign-in refreshes once as usual. If the store fails to
     * read or write the record of that refresh, the read throws the refusal, and sends no refresh.
     * A refused refresh token ends the session, and the read throws the refusal of the access
     * token.
     *
     * wagmi's `reconnect` drops an error of this call. The connector therefore emits a failed read
     * of the Tempo Account as wagmi's `error` at a reconnect, before it throws. If the
     * session stays, the next `connect` or `reconnect` reads the account again.
     *
     * @throws {AccountUnavailableError} When the session holds no access key, and Tempo ID returned
     *   no Tempo Account for the app. A third-party client ID, such as an origin, sends no read, so
     *   a sign-in without an access key gives it no address. Without `signIn` or `guest`, the call
     *   then throws before the sign-in. Over a held session without an access key, it signs in again.
     * @throws {Accounts.RequestError} When Tempo ID refuses the sign-in, or the read of the Tempo
     *   Account, as each sign-in plugin lists. If the access token is a DPoP token, and the
     *   instance holds no DPoP key or another DPoP key than the one that binds it, the read throws
     *   `invalid_dpop_proof` with status 400, and sends no request. Outside a browser, `isAuthorized`
     *   returns `false` for such a session, so wagmi's `reconnect` skips it, and `connect` signs
     *   in again. The user's denial, `access_denied` without a `reason`, throws
     *   `UserRejectedRequestError` instead. A read without its response and body within 25 seconds
     *   throws `server_error` with status 0, and the session stays, so the next `connect` reads the
     *   account again with no sign-in.
     * @throws {ChainNotConfiguredError} With `chainId`, for a chain outside the config's `chains`.
     * @throws {Accounts.SupersededError} When a sign-out ends the session that the sign-in set, or
     *   overtakes the read of the Tempo Account, before `connect` returns. wagmi stays disconnected.
     *   A sign-in in another tab that closes the dialog throws nothing: `connect` connects that
     *   tab's session. A call whose `accessKey` names permissions throws, since that session can
     *   lack the access key.
     * @throws {SignInIncompleteError} When the sign-in set no session: a redirect that left the
     *   page, a dismissed browser, or the email step of a passkey. A token refresh does not
     *   complete the sign-in. After a redirect, wagmi's
     *   `reconnect` connects on the page that the browser returns to.
     * @throws {SignInRequiredError} Without `signIn`, when the instance holds no session, and each
     *   of its sign-in plugins takes input, such as `email`.
     * @throws {UserRejectedRequestError} When the user closes the sign-in, such as the dialog or
     *   the popup, when a later sign-in replaces it, when another passkey prompt of the page is
     *   pending, or when the user denies the request, such as with Deny on the approval page or for
     *   a device code. A pending passkey prompt continues. It is Viem's error, with `code` 4001,
     *   as wagmi's other connectors throw it. Its `cause` holds the sign-in's `AbortError`, or the
     *   denial's `Accounts.RequestError` with `access_denied` and no `reason`. wagmi stays
     *   disconnected. A failed `connect` with `chainId` selects the earlier chain again, also in
     *   the store, unless another session replaced the held one, or it ended, during the call. A
     *   token refresh replaces no session. If the switch of an earlier `connect` still waits, an
     *   explicit `chainId` selects its chain after that switch, even for the current chain.
     *   A sign-in that set no session, such as a redirect, keeps the selected chain.
     *
     * @example
     * ```ts
     * import { connect } from '@wagmi/core'
     * import { UserRejectedRequestError } from 'viem'
     *
     * // A sign-in without an access key, also over a held session.
     * await connect(config, { accessKey: false, connector })
     *
     * // A sign-in of a plugin that takes input, which receives the call's `accessKey`.
     * await connect(config, {
     *   connector,
     *   signIn: (instance, { accessKey }) =>
     *     instance.email.signIn({ accessKey, code, email: address }),
     * })
     *
     * // The user closed the sign-in, or denied the request.
     * const error = await connect(config, { connector }).catch((error) => error)
     * if (error instanceof UserRejectedRequestError) return
     * ```
     */
    connect<withCapabilities extends boolean = false>(
      parameters?: ConnectParameters<plugins, withCapabilities>,
    ): Promise<ConnectReturnType<withCapabilities>>
    /**
     * Returns the connector's instance, and creates it on the first call. The instance holds the
     * namespace of each plugin, such as `instance.email`, and the `viem` plugin's client.
     *
     * @example
     * ```ts
     * const instance = await connector.getInstance()
     * await instance.email.sendCode({ email: address })
     * ```
     */
    getInstance(): Promise<Instance<plugins>>
  }

  /**
   * The EIP-1193 provider over the instance's client, which the connector's `getProvider` returns.
   * It serves these methods with the instance, and sends every other method to the chain's RPC:
   *
   * - `eth_accounts`: the session's account, or none while signed out.
   * - `eth_chainId`: the chain's ID.
   * - `eth_requestAccounts`: the session's account, after a sign-in when the instance holds no
   *   session.
   * - `eth_sendTransaction`: the hash of the transaction, which the access key signs.
   * - `eth_signTransaction`: the serialized transaction, which the access key signs.
   * - `eth_signTypedData_v4`: the signature of the typed data.
   * - `personal_sign`: the signature of the message.
   *
   * The provider emits `accountsChanged` for a new account and `disconnect` at a sign-out.
   * A new access key for the same account on the provider's chain emits neither event.
   *
   * @throws {Provider.UnauthorizedError} From `personal_sign`, `eth_signTypedData_v4`,
   *   `eth_sendTransaction`, and `eth_signTransaction`, for an address other than the session's
   *   account.
   * @throws {UserRejectedRequestError} From `eth_requestAccounts`, when the user closes the
   *   sign-in or denies the request, as the connector's `connect` does.
   */
  type Provider = Provider.Provider<undefined, true>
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
  // The sign-out hooks of each instance's connectors, one for each config that the plugin creates.
  const signOuts = new WeakMap<Plugin.Context, Set<() => void>>()
  // The `viem` plugin that the plugin adds to each instance without one. Its `pay` hook sends the
  // instance's payments with the access key, as the hook of a `viem` plugin in `plugins` does.
  const viems = new WeakMap<Plugin.Context, ReturnType<typeof viem>>()

  const plugin = Plugin.from({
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
  // The hook only forwards to the `viem` plugin's own, so a payment can retry through it.
  return Object.assign(plugin, { [pay]: plugin.hooks?.pay })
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

/**
 * The session that an account's commit settled on, or another sign-in's session, whose account the
 * read starts again for.
 */
type Settled =
  | {
      /** Another sign-in's session, which the read starts again for. */
      other: Session.Any
    }
  | {
      /** The session with its account. */
      session: Session.Any
    }

/**
 * The client's actions that sign with `account`. Viem's actions, such as `writeContract` and
 * `Actions.token.transferSync`, send through them.
 */
const signers = new Set([
  'approve',
  'approveSync',
  'deployContract',
  'sendCalls',
  'sendCallsSync',
  'sendTransaction',
  'sendTransactionSync',
  'signAuthorization',
  'signMessage',
  'signTransaction',
  'signTypedData',
  'transfer',
  'transferSync',
  'writeContract',
  'writeContractSync',
])

/**
 * The actions of a group that take `account` as their target, not their signer, such as
 * `token.getBalance` and `faucet.fundSync`.
 */
const groupReads = /^(call|estimate|fund|get|read|simulate|verify|watch)/

/** The members of a client that are its settings, not its action groups. */
const settingKeys = new Set([
  'account',
  'batch',
  'ccipRead',
  'chain',
  'tokens',
  'transport',
])

/** The wallet requests that the client of `getClient` signs for the connected account. */
const walletMethods = {
  /**
   * The requests that send a transaction and return its hash, which the client sends with its own
   * `sendTransaction`. Viem's synchronous actions send one of them, then wait for the receipt.
   * `eth_sendTransactionSync` returns a receipt, so it stays with the chain's RPC.
   */
  transaction: new Set(['eth_sendTransaction', 'wallet_sendTransaction']),
}

/** The IDs of the plugins whose `signIn` takes no input, which `connect` runs without `signIn`. */
const defaultSignInIds = new Set(['device', 'dialog', 'passkey', 'redirect'])

/** The members of every connector's instance, whatever its plugins. */
type Base = Accounts.Accounts<readonly [ReturnType<typeof viem>]>

/** The options of the connector's `connectIfChosen`. */
type ChosenOptions = {
  /**
   * Whether the session connects only if wagmi's storage holds wagmi's state. Without the state,
   * another wallet can hold the current connection. Defaults to `false`.
   */
  persisted?: boolean | undefined
  /**
   * Whether the connector held wagmi's current connection before the session, such as one that an
   * expiry or wagmi's own `disconnect` ended. Defaults to `false`.
   */
  resumes?: boolean | undefined
}

/** The options of the connector's `saved`. */
type SavedOptions = {
  /**
   * Whether the caller's call started the instance's first read of the store before `saved`, such
   * as a `connect` with `chainId`, so that read is current. Defaults to `false`.
   */
  current?: boolean | undefined
  /**
   * Whether the read renews a stored session whose access key expired, as wagmi's `reconnect`
   * does on a page of a first-party app. Defaults to `false`.
   */
  renew?: boolean | undefined
}

/** The `signIn` of a sign-in plugin's namespace. */
type SignInFn = {
  signIn: (parameters: {
    accessKey: SignIn.AccessKeyOption
  }) => Promise<unknown>
}

/**
 * Returns the parameters of a Viem transaction action for the transaction of a wallet request. The
 * client's account signs, so `from` never applies. JSON-RPC names the calldata `input` or `data`,
 * and Viem reads only `data`, so `input` applies when `data` is absent.
 */
function transactionOf(request: TransactionRequest.Rpc) {
  const { from: _, input, ...transaction } = TransactionRequest.fromRpc(request)
  return { ...transaction, data: transaction.data ?? input }
}

/** Returns the result of `fn` as a promise, which rejects with the error that `fn` throws. */
function settle<value>(fn: () => value): Promise<value> {
  return new Promise((resolve) => resolve(fn()))
}

/**
 * Returns the address of `session`'s account, or `undefined` without an access key and an account.
 * A guest session's account is its own address.
 */
function addressOf(session: Session.Any | undefined) {
  if (session && Session.guest(session)) return session.address
  return (
    session?.accessKey?.account ??
    session?.account?.address ??
    session?.accessKeys?.[0]?.account
  )
}

/**
 * The time, in milliseconds, for which the store keeps a recovery record, well past
 * {@link recoveryWindow}, so a slow refusal of a read that started within the window still reads
 * the record on a store that enforces entry expiry.
 */
const recoveryLife = 10 * 60_000

/**
 * The time, in milliseconds, after a refresh that followed a refused account read, in which the
 * refused read of another session throws, and sends no refresh.
 */
const recoveryWindow = 60_000

/**
 * The record of the last refresh after a refused account read of the app, which every context on
 * the store reads, such as another tab. The refresh writes it under its lock, before its request.
 * The key starts with the session's name, so the record of one instance never blocks the refresh of
 * the session of another configured chain or resource set. The record holds no user ID and no token,
 * since a store can keep it after its expiry, such as IndexedDB.
 */
type Recovery = {
  /** When the refresh wrote the record, in milliseconds since the epoch. */
  at: number
  /** The SHA-256 digest of the refresh token that the refresh sent. */
  refreshToken: string
  /** The SHA-256 digest of the refused access token. */
  refused: string
  /**
   * The SHA-256 digest of the refresh token that the recovery refresh received, once committed, so
   * another instance identifies it without the rotation list.
   */
  successor?: string | undefined
}

/**
 * The account reads of the sessions of an instance, which every connector over the instance
 * shares, so the connectors of several configs share one request.
 */
type Reads = {
  /** The read in progress of each session without an address, which every caller awaits. */
  pending: WeakMap<Session.Any, Promise<Session.Any>>
  /**
   * The sessions that a refresh after a refused read issued. A refused read of such a session
   * throws, and sends no refresh, at any time.
   */
  recovered: WeakSet<Session.Any>
  /** The last read that started for each session, also after it settled. */
  started: WeakMap<Session.Any, Promise<Session.Any>>
}

/**
 * Returns whether `value` is the record of a refresh that `refreshToken` followed after a refused
 * read: the record names another refused access token than `refused`, the refused read started at
 * `sentAt` within the window after the record, and `refreshToken` matches the recorded refresh
 * token, its recorded `successor`, or follows them in `rotations`. A record dated after `sentAt`
 * came after the read started, such as after the device clock stepped backward, so it blocks
 * nothing. Unreadable, pending, or incomplete rotations since the record fail closed within the
 * window.
 */
function follows(value: unknown, options: follows.Options) {
  const { refreshToken, refused, rotations, sentAt } = options
  if (typeof value !== 'object' || value === null) return false
  const {
    at,
    refreshToken: recordedRefreshToken,
    refused: recorded,
    successor,
  } = value as Partial<Recovery>
  if (
    typeof at !== 'number' ||
    typeof recordedRefreshToken !== 'string' ||
    typeof recorded !== 'string' ||
    (successor !== undefined && typeof successor !== 'string')
  )
    return false
  if (recorded === refused) return false
  if (!(at <= sentAt && sentAt < at + recoveryWindow)) return false
  const digest = Hash.sha256(Bytes.fromString(refreshToken), { as: 'Hex' })
  if (digest === recordedRefreshToken) return true
  if (successor !== undefined && digest === successor) return true
  if (!rotations) return true
  const start = rotations.find((entry) => entry.from === recordedRefreshToken)
  let from: string | undefined
  let anchored = false
  if (start) {
    anchored = true
    if (start.to) {
      if (start.to === refreshToken) return true
      from = Hash.sha256(Bytes.fromString(start.to), { as: 'Hex' })
    } else if (successor !== undefined) {
      from = successor
    } else {
      return true
    }
  } else if (successor !== undefined) {
    from = successor
  }
  if (from !== undefined) {
    for (const _ of rotations) {
      const entry = rotations.find((entry) => entry.from === from)
      if (!entry) break
      anchored = true
      if (!entry.to) return true
      if (entry.to === refreshToken) return true
      from = Hash.sha256(Bytes.fromString(entry.to), { as: 'Hex' })
    }
  }
  // Without an anchor in the rotation list, a full or truncated list may have evicted the lineage
  // since the recovery, so fail closed.
  if (
    !anchored &&
    InternalSession.machines.lacks({ entries: rotations, since: at })
  )
    return true
  return false
}

declare namespace follows {
  type Options = {
    /** The refresh token of the session whose account read Tempo ID refused. */
    refreshToken: string
    /** The SHA-256 digest of the access token that Tempo ID refused. */
    refused: string
    /** The store's refresh token rotations, or `undefined` when their read failed. */
    rotations: readonly InternalSession.Rotation[] | undefined
    /** When the refused read sent the access token, in milliseconds since the epoch. */
    sentAt: number
  }
}

/** A refused account read of a session. */
type Refusal = {
  /** The error of the read. */
  error: unknown
  /** When the read sent the access token, in milliseconds since the epoch. */
  sentAt: number
}

/**
 * Delivers connector events in registration order. Each config has its own disconnect
 * subscription. Disconnect reaches every listener before surfacing the first error.
 * EventEmitter3's public listener list omits the receiver and one-shot flag.
 */
function emitConnection(
  emitter: Parameters<CreateConnectorFn>[0]['emitter'],
  options:
    | {
        /** The callback pairs of wagmi's configs. */
        handlers: readonly machines.disconnect.Handlers[]
        removed: () => void
        type: 'disconnect'
      }
    | {
        data: { accounts: readonly Address.Address[]; chainId: number }
        /**
         * wagmi's own `change` and `disconnect` listeners, each with the `connect` handler of its
         * config. The call adds new ones.
         */
        owned: WeakMap<object, object>
        setup: (() => void) | undefined
        type: 'connect'
      },
) {
  type Listener = {
    context: unknown
    fn: (event: { uid: string }) => void
    once: boolean
  }
  const source = emitter._emitter as typeof emitter._emitter & {
    _events?: Partial<Record<'connect' | 'disconnect', Listener | Listener[]>>
  }
  const records = source?._events?.[options.type]
  if (!records) {
    if (options.type === 'connect') emitter.emit('connect', options.data)
    else emitter.emit('disconnect')
    return
  }

  // Additions and removals during delivery affect the next event, not this snapshot.
  const listeners = Array.isArray(records) ? records.slice() : [records]
  const event = {
    uid: emitter.uid,
    ...(options.type === 'connect' && options.data),
  }
  let handler: (() => void) | undefined
  const errors: unknown[] = []
  for (const listener of listeners) {
    if (listener.once)
      source.removeListener(options.type, listener.fn, undefined, true)
    const pair =
      options.type === 'disconnect'
        ? options.handlers.find((entry) => entry.disconnect === listener.fn)
        : undefined
    try {
      if (options.type === 'connect' && listener.fn === options.setup) {
        const { owned } = options
        const added = follow(emitter, {
          connect: () => listener.fn.call(listener.context, event),
          owned,
          setup: options.setup,
        })
        if (added) handler = added
      } else if (pair)
        // wagmi adds its `connect` handler again only if the emitter has none, so an app's listener
        // would leave the next session of the instance without a connection.
        count(emitter, {
          events: ['connect'],
          fn: () => listener.fn.call(listener.context, event),
          own: (fn) => fn === pair.connect,
        })
      else listener.fn.call(listener.context, event)
    } catch (error) {
      if (options.type === 'connect') throw error
      errors.push(error)
    } finally {
      // A prior observer can detach wagmi's handler without cancelling this delivery.
      if (
        options.type === 'disconnect' &&
        pair &&
        !source.listeners('disconnect').includes(listener.fn)
      )
        options.removed()
    }
  }
  if (errors.length) throw errors[0]
  return handler
}

/**
 * Runs `fn`, a handler of wagmi, while the emitter counts only the listeners of `events` that `own`
 * accepts. wagmi's handlers read the count to decide whether to add their own listeners.
 */
function count(
  emitter: Parameters<CreateConnectorFn>[0]['emitter'],
  options: {
    events: readonly ('change' | 'connect' | 'disconnect')[]
    fn: () => void
    own: (listener: object) => boolean
  },
) {
  const { events, fn, own } = options
  emitter.listenerCount = (event) =>
    events.some((entry) => entry === event)
      ? emitter._emitter.listeners(event).filter(own).length
      : emitter._emitter.listenerCount(event)
  try {
    fn()
  } finally {
    // The emitter reads the method of its class again.
    Reflect.deleteProperty(emitter, 'listenerCount')
  }
}

/**
 * Runs wagmi's `connect` handler, and returns the `disconnect` listener that it adds, if any. wagmi
 * adds its `change` and `disconnect` listeners only if the emitter has none, so an app's listener
 * would leave the connection without them, and so would those of another config that shares the
 * connector. During the call, the emitter counts only the listeners of the handler's own config.
 */
function follow(
  emitter: Parameters<CreateConnectorFn>[0]['emitter'],
  options: {
    connect: () => void
    owned: WeakMap<object, object>
    /** wagmi's `connect` handler, which identifies its config. */
    setup: object
  },
) {
  const { connect, owned, setup } = options
  const events = ['change', 'disconnect'] as const
  const before = new Set<object>(
    events.flatMap((event) => emitter._emitter.listeners(event)),
  )
  count(emitter, {
    events,
    fn: connect,
    own: (fn) => owned.get(fn) === setup,
  })

  for (const event of events)
    for (const fn of emitter._emitter.listeners(event))
      if (!before.has(fn)) owned.set(fn, setup)
  return emitter._emitter.listeners('disconnect').find((fn) => !before.has(fn))
}

/**
 * Returns a connector over the instance that `source.create` returns. The connector calls it once,
 * at the first use of the instance.
 */
function connector<const plugins extends readonly Plugin.Option[]>(source: {
  /** The connector's chain, one of the config's `chains`. Defaults to the config's first chain. */
  chainId?: number | undefined
  create: (
    config: Parameters<CreateConnectorFn>[0],
    chain: Chain,
    hooks: {
      /** Runs after each sign-out of the instance, as the plugin hook `afterSignOut` does. */
      afterSignOut: () => void
    },
  ) => {
    context: Plugin.Context
    instance: Base
  }
  defaultSignIn: string | undefined
  /** Whether the instance exists already, so the connector reads it at setup, also on a server. */
  eager?: boolean | undefined
  /**
   * The account reads of the instance's sessions, which every connector over the instance shares.
   * Defaults to the connector's own.
   */
  reads?: Reads | undefined
}): CreateConnectorFn<tempoId.Provider, tempoId.Properties<plugins>> {
  const { defaultSignIn } = source

  return (config) => {
    const chain = (() => {
      if (source.chainId === undefined) return config.chains[0]
      const found = config.chains.find((entry) => entry.id === source.chainId)
      if (!found) throw new ChainNotConfiguredError({ chainId: source.chainId })
      return found
    })()
    // The listeners of the provider that follows the instance's chain, which alone receives
    // `chainChanged`.
    const emitter = Provider.createEmitter()
    // The listeners of every provider, which each receive `accountsChanged` and `disconnect`.
    // The listeners of each named chain's provider, with the read of its own chain's account.
    const named = new Map<
      ReturnType<typeof Provider.createEmitter>,
      () => Promise<readonly Address.Address[]>
    >()
    const emitters = new Set<ReturnType<typeof Provider.createEmitter>>([
      emitter,
    ])
    // The providers of each named chain, and the one that follows the instance's chain, so a
    // provider's listeners stay with it.
    const providers = new Map<number | 'instance', tempoId.Provider>()
    let context: Plugin.Context | undefined
    let instance: Base | undefined
    // The account reads of the instance's sessions, which the connectors of several configs share.
    const reads: Reads = source.reads ?? {
      pending: new WeakMap(),
      recovered: new WeakSet(),
      started: new WeakMap(),
    }
    // The clients that {@link ownAccount} returns, for each client of the instance.
    const owned = new WeakMap<object, object>()
    // The sign-outs of `disconnect` in progress. The session empties at once, but wagmi's connection
    // ends only once the sign-out settles, so a failed revocation leaves wagmi connected, and wagmi's
    // next `disconnect` calls the connector again, whose sign-out then revokes the refresh token. The
    // next sign-out or sign-in of the instance itself ends that connection too.
    const disconnects = createActor(machines.disconnect).start()
    // wagmi's own listeners of the connection, apart from those that the app adds to the emitter,
    // each with the `connect` handler of its config.
    const listening = new WeakMap<object, object>()
    // The refusals of restores that the running `isAuthorized` calls emitted. Concurrent calls share
    // one restore, so each refusal is one wagmi `error`. The last call to end clears them, so an equal
    // value of a later restore is a new `error`.
    const refusals = { calls: 0, emitted: new Set<unknown>() }
    // The `connect` calls with `chainId` that switched the chain, so a failed one selects the
    // earlier chain again.
    const connects = createActor(machines.connect).start()

    // A wrapper may delay its delegate. The announcement alone does not mean that wagmi
    // will install handlers: only a successful delegate produces a result to register.
    config.emitter.on('message', (message) => {
      if (message.type === 'connecting')
        disconnects.send({ type: 'action.announce' })
    })

    /** Returns whether `error` is a user close or denial. */
    function isRejection(error: unknown) {
      return (
        (error as { name?: unknown } | undefined)?.name === 'AbortError' ||
        Callback.denied(error)
      )
    }

    /** Rethrows `error`, wrapped as `UserRejectedRequestError` for a user close or denial. */
    function rethrowRejection(error: unknown): never {
      // wagmi and EIP-1193 read a refused request as code 4001, which a closed dialog or popup
      // is, and so is the user's denial.
      if (isRejection(error)) throw new UserRejectedRequestError(error as Error)
      throw error
    }

    /**
     * Returns the address of the instance's session, and signs the user in first when the instance
     * holds no session, the call names `accessKey`, or {@link foreign} or {@link unaddressed} names
     * the session.
     */
    async function connectInstance(
      parameters: tempoId.ConnectParameters<plugins>,
      options: SavedOptions = {},
    ): Promise<Address.Address> {
      const { accessKey, isReconnecting, signIn } = parameters

      // The user's denial rejects the sign-in, or, on the page that a redirect returns to, the
      // restore of its callback.
      const session = await (async () => {
        // wagmi's `reconnect` calls `isAuthorized` first, which reads the store outside a
        // page, so a reconnect takes its session without a second read.
        if (isReconnecting) return await restored()
        // The first `connect` starts the instance's first read of the store, which is current, so
        // the store is read once.
        const current = await saved(options)
        const instance = getInstance()
        // Over a session that {@link foreign} or {@link unaddressed} names, `connect` signs in
        // again.
        if (
          current &&
          accessKey === undefined &&
          !foreign(current) &&
          !unaddressed(current)
        )
          return current
        // Without a session, the instance drops the sign-in's tokens, which stay live at Tempo ID.
        if (!instance.session.actor) throw new StoreRequiredError()
        // Outside a page, such as in Node or React Native, the dialog has no page to show, so the
        // first other plugin that signs in without input signs in.
        const fallback =
          typeof document === 'undefined'
            ? Object.keys(instance).find(
                (key) => key !== 'dialog' && defaultSignInIds.has(key),
              )
            : defaultSignIn
        if (!signIn && !fallback) throw new SignInRequiredError()
        // The sign-in would give no address, so the user signs in only where it can connect. An
        // app's own `signIn` can request an access key that the call does not name, and the sign-in
        // of an instance with `guest` can start a guest session, which has an address.
        if (
          !signIn &&
          !instance.config.guest &&
          ClientId.thirdParty(instance.config.clientId) &&
          !SignIn.accessKey(context!, accessKey)
        )
          throw new AccountUnavailableError()
        const started = instance.session.actor.getSnapshot()
        let superseded: Accounts.SupersededError | undefined
        try {
          if (signIn)
            await signIn(instance as tempoId.Instance<plugins>, { accessKey })
          else
            await (instance as unknown as Record<string, SignInFn>)[
              fallback!
            ]!.signIn({ accessKey })
        } catch (error) {
          // Another tab's sign-in closes the dialog. Its session can lack the requested access key.
          if (!(error instanceof Accounts.SupersededError)) throw error
          if (accessKey !== undefined && accessKey !== false) throw error
          superseded = error
        }

        const next = await instance.session.get()
        const grant = InternalSession.machines.granted(
          instance.session.actor.getSnapshot(),
          started,
        )
        if (grant === 'adopted' && accessKey)
          throw new Accounts.SupersededError()
        if (!current && next) return next
        if (!grant) {
          if (superseded) throw superseded
          return undefined
        }
        if (!next || next === current)
          throw superseded ?? new Accounts.SupersededError()
        return next
      })().catch(rethrowRejection)
      if (!session) throw new SignInIncompleteError()

      const actor = getInstance().session.actor
      const started = actor?.getSnapshot().context
      try {
        const address = addressOf(await withAccount(session))
        if (!address) throw new AccountUnavailableError()
        return address
      } catch (error) {
        // wagmi drops an error of this call at its `reconnect`, as it drops one of `isAuthorized`. A
        // sign-out or a sign-in that overtakes the read is no failure of it, also where the read
        // then fails or finds no account. A refusal that ends the session is one.
        const overtaken =
          error instanceof Accounts.SupersededError ||
          (!!started &&
            InternalSession.machines.overtaken({
              current: actor!.getSnapshot().context,
              excused: 0,
              restore: true,
              started,
            }))
        // wagmi's `error` carries an `Error`, and the store can reject with any value.
        if (isReconnecting && !overtaken)
          config.emitter.emit('error', {
            error:
              error instanceof Error
                ? error
                : new Error('The read of the Tempo Account failed.', {
                    cause: error,
                  }),
          })
        throw error
      }
    }

    /**
     * Ends wagmi's connection after a sign-out of the instance itself, such as `accounts.signOut()`,
     * that follows a failed `disconnect`.
     */
    function afterSignOut() {
      if (!machines.held(disconnects.getSnapshot()) || context?.session.get())
        return
      disconnects.send({ addressed: false, type: 'session.change' })
      endConnection()
    }

    // The account that each named chain's provider last reported.
    const reported = new WeakMap<object, Address.Address | undefined>()

    /**
     * Emits `accountsChanged` to each named chain's provider whose own chain's account changed. A
     * failed read emits nothing, so the promise needs no other handler.
     */
    function emitNamed() {
      for (const [entry, accountsOf] of named)
        void accountsOf()
          .then((own) => {
            if (!own[0] || !Address.validate(own[0], { strict: false })) {
              reported.delete(entry)
              return
            }
            const previous = reported.get(entry)
            if (previous && Address.isEqual(own[0], previous)) return
            reported.set(entry, own[0])
            entry.emit('accountsChanged', own)
          })
          .catch(() => undefined)
    }

    /** Returns the instance's chain ID, once its stored selection loads. */
    async function getChainId() {
      await loadChain()
      return getInstance().chain.get()
    }

    /** Loads the instance's stored chain selection without restoring the session. */
    async function loadChain() {
      getInstance()
      await context!.chain.load().catch(() => undefined)
    }

    /**
     * Selects the instance's chain, and returns the config's chain of it. Throws
     * {@link ChainNotConfiguredError} for a chain outside the config's `chains`.
     */
    async function switchChain(chainId: number) {
      const target = config.chains.find((entry) => entry.id === chainId)
      if (!target) throw new ChainNotConfiguredError({ chainId })
      // A queued switch ends the switch of a `connect` at its start, before its `chain.change`.
      connects.send({ type: 'chain.switch' })
      await getInstance().switchChain({ chainId })
      return target
    }

    /** Returns the address of the instance's session as a list, empty while signed out. */
    async function getAccounts(): Promise<readonly Address.Address[]> {
      const address = addressOf(await restoredSession())
      return address ? [address] : []
    }

    /** Returns the instance, and creates it on the first call. */
    function getInstance(): Base {
      if (instance) return instance
      const created = source.create(config, chain, { afterSignOut })
      context = created.context
      instance = created.instance
      // wagmi and the providers' listeners follow the instance's chain, also a switch through the
      // instance itself.
      instance.chain.subscribe((chainId) => {
        connects.send({ chainId, type: 'chain.change' })
        config.emitter.emit('change', { chainId })
        emitter.emit('chainChanged', Hex.fromNumber(chainId))
      })
      // The grant at the last change of the session, which tells a refresh from a sign-in.
      let grant = instance.session.actor?.getSnapshot().context.grant
      instance.session.subscribe((session, previous) => {
        const latest = instance!.session.actor!.getSnapshot()
        const refreshed = InternalSession.machines.updated(latest, grant)
        grant = latest.context.grant
        // A switch moves the session to its chain with the same tokens, and a refresh keeps its
        // grant, so only another session, such as a sign-in or a sign-out, ends the switch of a
        // `connect`.
        if (session?.accessToken !== previous?.accessToken && !refreshed)
          connects.send({ type: 'session.change' })
        // An authorization empties a saved session whose access key expired, and renews it. wagmi
        // stays connected, or reconnecting, until the authorization returns.
        if (
          !session &&
          instance!.session.status.get().status === 'reauthorizing'
        )
          return
        const snapshot = disconnects.getSnapshot()
        // The expiry ended wagmi's connection already, so the read that empties the session ends
        // nothing again, and a new session of the same account connects wagmi again.
        const ended = machines.expired(snapshot)
        if (!session && ended)
          return disconnects.send({ type: 'session.clear' })
        const shown = ended ? undefined : addressOf(previous)
        // `disconnect` ends wagmi's connection once its sign-out settles. The provider's listeners
        // receive the end of the session at once.
        if (!session && machines.signingOut(snapshot)) return onSignOut()
        // wagmi can hold the account of a session that `disconnect` ended, which a new session replaces.
        const stale = machines.stale(snapshot)
        const next = addressOf(session)
        if (session)
          disconnects.send({
            addressed: next !== undefined,
            type: 'session.change',
          })
        if (session && !next) {
          // A session without an access key or an account, such as a dialog's sign-in without an
          // access key, has no address until its account is read. The account's commit notifies
          // this subscriber again.
          if (shown) endSession()
          else if (stale) endConnection()
          // A failed read leaves wagmi disconnected, and `connect` reads the account again.
          void withAccount(session).catch(() => undefined)
          return
        }
        if (next === shown) {
          // A named chain's account can change alone, such as at a retry on its chain.
          if (session) emitNamed()
          return
        }
        // After an expiry ended wagmi's connection here, also after a read emptied the expired
        // session, the account's next session connects.
        if (next)
          onAccountsChanged([next], { resumes: machines.resumes(snapshot) })
        else endSession()
      })
      // A renewal that ends without a session ends the session that the subscriber kept: an
      // authorization that finds no Tempo ID session, or a sign-out during the renewal, which moves
      // the status to `pending` until the authorization returns.
      context!.session.status.subscribe((status, previous) => {
        // At its access keys' expiry, the instance keeps the session until a read empties it, and
        // the status signs out at once, so wagmi's connection ends with the status. An
        // authorization in progress keeps wagmi connected until it returns.
        const snapshot = instance!.session.actor?.getSnapshot()
        if (
          status.status === 'signedOut' &&
          snapshot &&
          InternalSession.machines.expired(snapshot)
        ) {
          const event = { type: 'session.expire' } as const
          const expires = disconnects.getSnapshot().can(event)
          disconnects.send(event)
          if (expires) onDisconnect()
        }
        if (
          previous.status === 'reauthorizing' &&
          status.status !== 'reauthorizing' &&
          status.status !== 'signedIn' &&
          addressOf(previous.session)
        ) {
          // A renewal that ends before a read empties the held expired session leaves the expiry's
          // end of wagmi's connection as it is, so that read ends nothing again.
          if (snapshot && InternalSession.machines.expired(snapshot)) return
          // The expiry ended wagmi's connection already, also if a read emptied the expired session
          // since, so a failed renewal ends nothing again.
          if (machines.resumes(disconnects.getSnapshot()))
            return disconnects.send({ type: 'session.clear' })
          endSession()
        }
      })
      return instance
    }

    /**
     * Returns the result of `client`'s own action for a wallet request from `client`'s account, such
     * as `eth_sendTransaction`, or `undefined` for any other request.
     */
    function walletRequest(
      client: object,
      parameters: { method: string; params?: unknown },
    ) {
      const params = (parameters.params ?? []) as readonly unknown[]
      const from = (() => {
        if (
          walletMethods.transaction.has(parameters.method) ||
          parameters.method === 'eth_signTransaction'
        )
          return (params[0] as { from?: unknown } | undefined)?.from
        if (parameters.method === 'personal_sign') return params[1]
        if (parameters.method === 'eth_signTypedData_v4') return params[0]
        return undefined
      })()
      if (
        typeof from !== 'string' ||
        !Address.validate(from, { strict: false })
      )
        return undefined
      // The client's account reads the session at each use, and throws while signed out.
      const current = (() => {
        try {
          return (client as { account?: { address?: Address.Address } }).account
            ?.address
        } catch {
          return undefined
        }
      })()
      if (!current || !Address.isEqual(from, current)) return undefined
      // The client's own actions send their requests through the client's `request`, which applies
      // the signal of a scope, and retry for a new access key as the client's actions do.
      const actions = client as {
        sendTransaction: (parameters: unknown) => Promise<unknown>
        signMessage: (parameters: unknown) => Promise<unknown>
        signTransaction: (parameters: unknown) => Promise<unknown>
        signTypedData: (parameters: unknown) => Promise<unknown>
      }
      if (parameters.method === 'personal_sign')
        return actions.signMessage({ message: { raw: params[0] as Hex.Hex } })
      if (parameters.method === 'eth_signTypedData_v4') {
        const typedData = params[1]
        return actions.signTypedData(
          typeof typedData === 'string' ? JSON.parse(typedData) : typedData,
        )
      }
      const transaction = transactionOf(params[0] as TransactionRequest.Rpc)
      if (parameters.method === 'eth_signTransaction')
        return actions.signTransaction(transaction)
      return actions.sendTransaction(transaction)
    }

    /**
     * Returns `client`, whose actions sign with the client's account also for a call that names that
     * account by address, as wagmi's actions pass the connected address. Viem reads an address as an
     * account of the node, which holds no access key, so the call would reach the chain's RPC. A call
     * that names another account keeps it.
     */
    function ownAccount<value extends object>(client: value): value {
      /** Returns `args` without an `account` that names the client's account by address. */
      function strip(args: readonly unknown[]) {
        const [parameters, ...rest] = args
        if (!parameters || typeof parameters !== 'object') return args
        // A coordinated authorization, such as `accessKey.signAuthorization` with `owner`, names
        // the account to authorize as `account`, and its `owner` signs.
        if ('owner' in parameters) return args
        const { account, ...other } = parameters as { account?: unknown }
        const address = (() => {
          if (typeof account === 'string') return account
          const entry = account as { address?: unknown; type?: unknown }
          if (entry?.type === 'json-rpc' && typeof entry.address === 'string')
            return entry.address
          return undefined
        })()
        if (!address || !Address.validate(address, { strict: false }))
          return args
        // The client's account reads the session at each use, and throws while signed out. Without a
        // session, such as after a failed `disconnect`, the call drops the address too, so it
        // rejects with the account's error instead of at the RPC.
        const current = (() => {
          try {
            return (client as { account?: { address?: Address.Address } })
              .account?.address
          } catch {
            return 'signedOut' as const
          }
        })()
        if (current === 'signedOut') return [other, ...rest]
        if (!current || !Address.isEqual(address, current)) return args
        return [other, ...rest]
      }

      /** Returns `fn`, called without an `account` that names the client's account by address. */
      function signer(fn: Function, object: object) {
        // A function proxy keeps the action's own members, such as `transfer.estimateGas`.
        return new Proxy(fn, {
          apply: (target, _, args: readonly unknown[]) =>
            Reflect.apply(target, object, strip(args)),
        })
      }

      /** Returns an action group, such as `token`, whose writes sign as the client's own actions do. */
      function group(value: object): object {
        const cached = owned.get(value)
        if (cached) return cached
        const wrapped = new Proxy(value, {
          get(object, key, receiver) {
            const member = Reflect.get(object, key, receiver)
            // A read, such as `getBalance`, reads `account` as its target, so it keeps it.
            if (typeof key !== 'string' || typeof member !== 'function')
              return member
            if (groupReads.test(key)) return member
            return signer(member, object)
          },
        })
        owned.set(value, wrapped)
        return wrapped
      }

      const cached = owned.get(client)
      if (cached) return cached as value
      const wrapped = new Proxy(client, {
        get(object, key, receiver) {
          const member = Reflect.get(object, key, receiver)
          if (typeof key !== 'string') return member
          // An action that Viem's tree-shakable actions call with the address as a JSON-RPC
          // account, such as `token.grantRoles`, sends a wallet request from it. The connector's
          // provider signs the request of the connected account with the access key.
          if (key === 'request' && typeof member === 'function')
            return (
              parameters: { method: string; params?: unknown },
              ...rest: readonly unknown[]
            ) => {
              const signed = walletRequest(object, parameters)
              if (signed) return signed
              return Reflect.apply(member, object, [parameters, ...rest])
            }
          // A client that `extend` or `scope` returns, such as wagmi's `getWalletClient`, signs
          // the same way.
          if (
            (key === 'extend' || key === 'scope') &&
            typeof member === 'function'
          )
            return (...args: readonly unknown[]) =>
              ownAccount(Reflect.apply(member, object, args) as object)
          // Viem binds the actions of a group to the client, so the group strips `account` itself.
          // The client's settings, such as `account`, stay as they are, so the retry of the viem
          // plugin finds the client's own account by identity.
          if (member && typeof member === 'object' && !settingKeys.has(key))
            return group(member)
          // Only an action that signs reads `account` as its signer. A read, such as `verifyHash`,
          // reads it as its target, so it keeps it.
          if (!signers.has(key) || typeof member !== 'function') return member
          return signer(member, object)
        },
      })
      owned.set(client, wrapped)
      return wrapped
    }

    /**
     * Returns the EIP-1193 provider over the instance's client of `chainId`, created once. Without
     * `chainId`, the provider follows the instance's chain at each request.
     */
    function getProvider(chainId: number | undefined): tempoId.Provider {
      const cached = providers.get(chainId ?? 'instance')
      if (cached) return cached
      const chainOf = () => chainId ?? getInstance().chain.get()

      /**
       * Returns the address that the provider's client signs as on its chain, which can differ from
       * the instance chain's. Empty while signed out.
       */
      async function accountsOf(): Promise<readonly Address.Address[]> {
        const address = (await restoredSession()) && currentAddress()
        if (address) return [address]
        reported.delete(listeners)
        return []
      }

      /** Returns the account of the held session on the provider's chain, without a restore. */
      function currentAddress() {
        try {
          return getInstance().viem({ chainId: chainOf() }).account?.address
        } catch {
          return undefined
        }
      }

      /**
       * Returns the client of the provider's chain once `address` is the address that it signs as,
       * and throws otherwise. The chain resolves once, after the session and the stored chain load,
       * so the check and the request use one client.
       */
      async function own(address: unknown) {
        await restored()
        const client = getInstance().viem({ chainId: chainOf() })
        // The client's account reads the session at each use, and throws while signed out.
        const current = (() => {
          try {
            return client.account?.address
          } catch {
            return undefined
          }
        })()
        // A string that is no address, such as a message in the address's position, is no account
        // of the session either.
        if (
          typeof address === 'string' &&
          current &&
          Address.validate(address, { strict: false }) &&
          Address.isEqual(address, current)
        )
          return client
        throw new Provider.UnauthorizedError({
          message: `Invalid account: ${String(address)} is not the session's account. Sign with the connected account.`,
        })
      }

      const listeners =
        chainId === undefined ? emitter : Provider.createEmitter()
      const provider = {
        ...listeners,
        async request(parameters: {
          method: string
          params?: unknown
        }): Promise<unknown> {
          const params = (parameters.params ?? []) as readonly unknown[]
          switch (parameters.method) {
            case 'eth_accounts':
              return accountsOf()
            case 'eth_chainId':
              // The stored chain loads before the provider reports it, without restoring the
              // session.
              if (chainId === undefined) await loadChain()
              return Hex.fromNumber(chainOf())
            case 'eth_requestAccounts':
              await connectInstance({})
              return accountsOf()
            case 'eth_sendTransaction': {
              const request = params[0] as TransactionRequest.Rpc
              const client = await own(request.from)
              return client.sendTransaction(transactionOf(request) as never)
            }
            case 'eth_signTransaction': {
              const request = params[0] as TransactionRequest.Rpc
              const client = await own(request.from)
              return client.signTransaction(transactionOf(request) as never)
            }
            case 'eth_signTypedData_v4': {
              const client = await own(params[0])
              const typedData = params[1]
              return client.signTypedData(
                (typeof typedData === 'string'
                  ? JSON.parse(typedData)
                  : typedData) as never,
              )
            }
            case 'personal_sign': {
              const client = await own(params[1])
              return client.signMessage({
                message: { raw: params[0] as Hex.Hex },
              })
            }
            default:
              // The following provider reads the chain once the stored selection loads.
              if (chainId === undefined) await loadChain()
              return getInstance()
                .viem({ chainId: chainOf() })
                .request(parameters as never)
          }
        },
      } as unknown as tempoId.Provider
      // The app's chain resolver can request this provider while its account is being seeded.
      providers.set(chainId ?? 'instance', provider)
      emitters.add(listeners)
      if (chainId !== undefined) {
        named.set(listeners, accountsOf)
        // A provider created after connect missed the session's first account notification.
        const session = context?.session.get()
        if (session) {
          // Resolve the same signer as the client, without starting a client or its background work.
          try {
            const instance = getInstance()
            const options = instance.viem[settings as never] as viem.Settings
            if (!Session.expired(session) && options.chain(chainId)) {
              const address = Session.guest(session)
                ? GuestKey.account(instance.config, { session }).address
                : Signer.fromSession(instance.config, session, {
                    chainId,
                    signer: 'fallback',
                  })?.address
              if (address && Address.validate(address, { strict: false }))
                reported.set(listeners, address)
            }
          } catch {
            // An unreadable saved signer reports no account until a valid session replaces it.
          }
        }
      }

      return provider
    }

    /**
     * Emits the change of the session's accounts to wagmi and to the providers' listeners. wagmi
     * reads `change` only for a connection of this connector, and `connect` without one, so a
     * sign-in through the instance itself connects wagmi too. `options.resumes` connects a session
     * that another context saved after an expiry ended wagmi's connection here.
     */
    function onAccountsChanged(
      accounts: readonly string[],
      options: ChosenOptions = {},
    ) {
      if (accounts.length === 0) return onDisconnect()
      const addresses = accounts.map((account) => Address.checksum(account))
      config.emitter.emit('change', { accounts: addresses })
      emitter.emit('accountsChanged', addresses)
      emitNamed()
      // wagmi's `connect` makes this connector the current one, so it follows only when no other
      // connector holds the current connection, never over another wallet. A failed read of
      // wagmi's storage counts as none, so the promise needs no other handler.
      void connectIfChosen(addresses, options)
    }

    /**
     * Emits wagmi's `connect` unless another connector holds wagmi's current connection. A session
     * that another context saved connects only with `options.resumes`.
     */
    async function connectIfChosen(
      addresses: readonly Address.Address[],
      options: ChosenOptions = {},
    ) {
      // Without storage, the connector cannot read wagmi's current connection, so it connects
      // nothing, never over another wallet. `connect` and `reconnect` connect it.
      if (!config.storage) return
      // wagmi's storage holds the state of the context that wrote it last, such as another tab of
      // the page, so for a session that another context saved, it does not name this context's
      // current connection. `connect` and `reconnect` connect such a session. A connection of this
      // connector that the session's end ended here resumes with it.
      const { actor } = getInstance().session
      if (
        !options.resumes &&
        actor &&
        InternalSession.machines.adopted(actor.getSnapshot())
      )
        return
      // wagmi persists its state, whose `current` names the connection that its actions use.
      // A resumed connection still yields to a wallet that wagmi's storage names, such as one that
      // the tab connected after the end.
      const store = await (async () =>
        (await config.storage?.getItem('store')) as
          | {
              state?: {
                connections?: Map<string, { connector?: { id?: string } }>
                current?: string | null
              }
            }
          | null
          | undefined)().catch(() => undefined)
      if (options.persisted && !store?.state) return
      const current = store?.state?.current
      const holder = current
        ? store?.state?.connections?.get?.(current)?.connector?.id
        : undefined
      if (holder && holder !== 'tempoId') return
      // A sign-out, another sign-in, or an access key expiry can occur during the storage read.
      // The instance keeps an expired session for renewal, but wagmi must not reconnect it.
      const session = context?.session.get()
      if (!session || Session.expired(session)) return
      const held = addressOf(session)
      if (!held || !Address.isEqual(held, addresses[0]!)) return
      // `isAuthorized` refuses such a session, so a late read connects it neither.
      if (foreign(session)) return
      disconnects.send({ type: 'connection.start' })
      const setup = disconnects.getSnapshot().context.connect
      const handler = emitConnection(config.emitter, {
        data: { accounts: addresses, chainId: getInstance().chain.get() },
        owned: listening,
        setup,
        type: 'connect',
      })
      if (setup && handler)
        register({ connect: setup, disconnect: handler }, false)
    }

    /**
     * Returns whether `session` is a session outside a browser whose tokens another DPoP key binds,
     * such as the DPoP key of an earlier run that the store did not keep. Every request refuses its
     * tokens, and no other context holds that DPoP key, so wagmi connects to no such session. A
     * page or a worker keeps it, since another context of the browser can hold that DPoP key.
     */
    function foreign(session: Session.Any) {
      return (
        Session.tempoId(session) &&
        Api.page() === undefined &&
        Api.unbound(getInstance().config, session)
      )
    }

    /**
     * Ends wagmi's connection at the end of the instance's session outside `disconnect`, such as
     * another tab's sign-out, so the next session resumes a connection that this connector held.
     */
    function endSession() {
      disconnects.send({ type: 'session.end' })
      onDisconnect()
    }

    /**
     * Returns whether `session` never has an address: a third-party app's session without an access
     * key, whose account Tempo ID returns to first-party apps alone.
     */
    function unaddressed(session: Session.Any) {
      return (
        ClientId.thirdParty(getInstance().config.clientId) &&
        addressOf(session) === undefined
      )
    }

    /** Emits the end of the session to wagmi and to the providers' listeners. */
    function onDisconnect() {
      endConnection()
      onSignOut()
    }

    /**
     * Wagmi passes the connector an emitter, not its config. Its connect and reconnect actions
     * synchronously detach the setup handler and register their change and disconnect handlers
     * after connector.connect returns. A new shared config removes a setup callback that never
     * followed this emitter. A config that disconnected first reinstalls its own callback pair.
     */
    function trackActions(connect: () => void) {
      const emitter = config.emitter
      const off = emitter.off.bind(emitter)
      const on = emitter.on.bind(emitter)
      // A disconnect action reveals its callback pair in reverse. It does not register an
      // active connection. Confirm both identities when a later connect installs the pair.
      const detached = new WeakMap<object, object>()
      type Registration =
        | {
            connect: object
            event: 'change' | 'disconnect'
            expected?: object | undefined
          }
        | { event: 'detach' }
        | { disconnect: object; event: 'setup' }
      let next: Registration | undefined
      emitter.off = (event, listener) => {
        const registration = next
        next = undefined
        if (event === 'change') {
          next = { event: 'detach' }
          queueMicrotask(() => {
            next = undefined
          })
        } else if (event === 'disconnect' && registration?.event === 'detach') {
          next = { disconnect: listener, event: 'setup' }
        } else if (event === 'connect') {
          const known =
            listener === connect ||
            disconnects
              .getSnapshot()
              .context.handlers.some((entry) => entry.connect === listener)
          // An app can move its own active observer through the same three emitter calls.
          const discovering = disconnects.getSnapshot().context.awaiting > 0
          const expected = detached.get(listener)
          if (
            known ||
            (discovering &&
              (expected ||
                !emitter._emitter.listeners('connect').includes(listener)))
          ) {
            next = {
              connect: listener,
              event: 'change',
              expected: known ? undefined : expected,
            }
            queueMicrotask(() => {
              next = undefined
            })
          }
        }
        off(event, listener)
      }
      emitter.on = (event, listener) => {
        on(event, listener)
        const registration = next
        next = undefined
        // Even a config without a connection installs its setup callback at disconnect.
        if (event === 'connect' && registration?.event === 'setup') {
          detached.set(listener, registration.disconnect)
          // wagmi's `disconnect` removes the connection once the connector's call returns, also when
          // a sign-in set a new session during the sign-out. wagmi removes it in this task, so the
          // new session connects after it.
          const snapshot = disconnects.getSnapshot()
          if (
            machines.replaced(snapshot) &&
            snapshot.context.handlers.some(
              (entry) => entry.disconnect === registration.disconnect,
            )
          ) {
            disconnects.send({ type: 'connection.start' })
            queueMicrotask(resume)
          }
          return
        }
        if (event !== registration?.event) return
        if (event === 'change') {
          // The setup callback can reattach change itself. Only an action switches callbacks.
          if (listener !== registration.connect) {
            listening.set(listener, registration.connect)
            next = { ...registration, event: 'disconnect' }
          }
        } else if (
          !registration.expected ||
          listener === registration.expected
        ) {
          listening.set(listener, registration.connect)
          register(
            { connect: registration.connect, disconnect: listener },
            true,
          )
        }
      }
    }

    /** Connects wagmi to the held session again, after its `disconnect` removed the connection. */
    function resume() {
      const address = addressOf(context?.session.get())
      if (!address) return
      // A failed read of wagmi's storage connects nothing, so the promise needs no other handler.
      void connectIfChosen([Address.checksum(address)], {
        persisted: true,
        resumes: true,
      })
    }

    /** Keeps the callback pair while either end still follows the emitter. */
    function register(handler: machines.disconnect.Handlers, action: boolean) {
      disconnects.send({
        action,
        active: [
          ...config.emitter._emitter.listeners('connect'),
          ...config.emitter._emitter.listeners('disconnect'),
        ],
        handler,
        type: 'listeners.register',
      })
    }

    /** Returns whether any config still listens for this connector's disconnect. */
    function subscribed() {
      const { handlers } = disconnects.getSnapshot().context
      return config.emitter._emitter
        .listeners('disconnect')
        .some((fn) => handlers.some((entry) => entry.disconnect === fn))
    }

    /** Emits the end of wagmi's connection to wagmi. */
    function endConnection() {
      emitConnection(config.emitter, {
        handlers: disconnects.getSnapshot().context.handlers,
        removed: () => disconnects.send({ type: 'connection.removed' }),
        type: 'disconnect',
      })
    }

    /** Emits the end of the session to the providers' listeners. */
    function onSignOut() {
      const error = new Provider.DisconnectedError({
        message: 'The user signed out.',
      })
      for (const entry of emitters) entry.emit('disconnect', error)
      // A later sign-in of the same account reports it again to each named chain's provider.
      for (const [entry] of named) reported.delete(entry)
    }

    /**
     * Returns the instance's session once an authorization in progress returns, such as the page's
     * restore with `reauthorize`, so wagmi stays reconnecting while the status is `pending` or
     * `reauthorizing`.
     */
    async function restored(
      options: Pick<SavedOptions, 'renew'> = {},
    ): Promise<Session.Any | undefined> {
      const instance = getInstance()
      // On a page of a first-party app, as the `react` plugin's first render does, wagmi's
      // `reconnect` renews a stored session whose access key expired. Every other read empties it.
      const renews =
        options.renew &&
        typeof document !== 'undefined' &&
        !ClientId.thirdParty(instance.config.clientId)
      // A plain read comes first, so a page without an expired session opens no authorization and
      // its status stays `signedOut`.
      const read = await instance.session.get()
      const session =
        !read && renews && renewable()
          ? await instance.session.get({ reauthorize: renew })
          : read
      const { actor } = instance.session
      if (session || !actor) return session
      // `waitFor` resolves at once for a snapshot that is settled already.
      await waitFor(
        actor,
        (snapshot) =>
          snapshot.matches('signedIn') || snapshot.matches('signedOut'),
      )
      return instance.session.status.get().session
    }

    /** Returns {@link restored}, treating a user close or denial as signed out. */
    function restoredSession() {
      return restored().catch((error: unknown) => {
        if (isRejection(error)) return undefined
        throw error
      })
    }

    /**
     * Returns the expired access key that {@link renew} requests again: the access key of a Tempo ID
     * session that the instance holds as renewing. A local or guest session keeps its own sign-in,
     * and a session without an access key gains none. An access key without a signer or a lifetime
     * cannot be requested again.
     */
    function renewable() {
      const renewing = context!.session.renewing()
      if (!renewing || !Session.tempoId(renewing)) return undefined
      const { accessKey } = renewing
      if (!accessKey?.lifetime || !AccessKeyMeta.held(accessKey))
        return undefined
      return accessKey
    }

    /**
     * Renews the expired session of {@link renewable} through the instance's `authorize`, and
     * returns the new session. It names the expired access key's account, so Tempo ID refuses it
     * for another user. Without the instance's `accessKey`, it requests the expired access key's
     * permissions for the same lifetime, and keeps that lifetime in the session; with one, it
     * requests the instance's `accessKey`. A sign-out or sign-in during the renewal overtakes it.
     * Without such a session, it sends no request. A failed renewal returns `undefined`.
     */
    async function renew(): Promise<Session.Any | undefined> {
      const accessKey = renewable()
      if (!accessKey) return undefined
      const result = await getInstance()
        .authorize({ account: accessKey.account })
        .catch(() => undefined)
      if (!result) return undefined
      const { upgradeAvailable: _, ...session } = result
      return session
    }

    /**
     * Returns the instance's session as {@link restored} does. Outside a page, no message tells the
     * instance of another context's change, such as another process's sign-in or sign-out on a
     * shared store, so it reads the store again, unless the call started the instance's first read
     * of the store, which is current. A page's other tabs send that message, so a page reads nothing
     * more. Nor does a `local` store with `connect`, such as `Store.memory`: no other process holds
     * its values, and every other instance on it posts each saved change through `connect`.
     */
    async function saved(
      options: SavedOptions = {},
    ): Promise<Session.Any | undefined> {
      // A call before the first read, such as the `isAuthorized` of the first `reconnect`, starts
      // it, so it reads no more. A read that started before the call can miss another context's
      // later change.
      getInstance()
      const current = options.current || context!.session.unread()
      const since = Clock.now()
      const session = await restored(options)
      if (typeof document !== 'undefined') return session
      if (current) return session
      const store = DefaultStore.get(context!.config.store)
      if (store?.local && store.connect) return session
      // A held session can be stale: another context can end it, or save one that replaces it.
      // A failed read keeps the held session, or leaves none. No commit follows the adoption, so the
      // reload runs the plugins' hooks. After an expiry, `restored` took in a read of the store,
      // so the reload reads nothing more.
      return await context!.session
        .reload({ hooks: true, since })
        .catch(() => session)
    }

    /**
     * Returns `session`, with the Tempo Account that Tempo ID selects for the app when it holds no
     * access key and no account, such as after a dialog's sign-in without an access key. The
     * session's subscriber and `connect` both read the account of a new session, so concurrent
     * reads of one session share one request.
     */
    function withAccount(held: Session.Any): Promise<Session.Any> {
      if (addressOf(held)) return Promise.resolve(held)
      const pending = reads.pending.get(held)
      if (pending) return pending
      const read = readAccount(held).finally(() => reads.pending.delete(held))
      reads.pending.set(held, read)
      reads.started.set(held, read)
      return read
    }

    /**
     * Returns the account of `session`, which replaced the session of a read, as {@link withAccount}
     * does. The subscriber started the read of `session` at its commit, in any connector over the
     * instance, so the call joins that read, also once it settled, and sends no second request.
     */
    function joinRead(session: Session.Any): Promise<Session.Any> {
      return reads.started.get(session) ?? withAccount(session)
    }

    /**
     * Returns the account of the instance's session after Tempo ID refused the access token of
     * `held` at its account read. Tempo ID refuses a live access token when the user's Tempo ID
     * session ended elsewhere, or the device clock is slow. One refresh tells the cases apart, as
     * `account.get` does. The read of the refreshed session, which the subscriber starts, ends this
     * one. Throws the refusal when no refresh follows it.
     */
    async function recover(
      held: Session.Any,
      refusal: Refusal,
    ): Promise<Session.Any> {
      const { error, sentAt } = refusal
      if (
        !(error instanceof Accounts.RequestError) ||
        error.reason !== 'invalid_token'
      )
        throw error
      // A refresh beside the read can replace the refused token, and the read of the new session
      // ends this one. A commit that keeps the token, such as of the account that another read
      // saved, replaces nothing.
      const current = context!.session.get()
      if (!current) throw error
      if (current.accessToken !== held.accessToken) return joinRead(current)
      // The refused read of a session that a refresh after a refusal issued throws, so the reads of
      // successive sessions never refresh without end.
      const { refreshToken } = held
      if (!refreshToken || reads.recovered.has(held)) throw error
      // Every context on the store reads the record of the last refresh after a refusal, such as
      // another tab. A failed read of the record sends no refresh, since the record can name the
      // refusal that this session followed.
      const store = DefaultStore.get(context!.config.store)
      const key = `${context!.session.name}:recovery`
      const refused = Hash.sha256(Bytes.fromString(held.accessToken), {
        as: 'Hex',
      })
      const [stored, rotations] = await Promise.all([
        store?.getItem(key).catch(() => {
          throw error
        }),
        context!.session.rotations(),
      ])
      if (follows(stored, { refreshToken, refused, rotations, sentAt }))
        throw error
      // Another read's refresh can commit its session while the record loads.
      const replaced = context!.session.get()
      if (!replaced) throw error
      if (replaced.accessToken !== held.accessToken) return joinRead(replaced)
      // The refresh sends only the refresh token of `held`, so the tokens of another user's sign-in
      // never rotate. The record lands under the lock, before the request, so a context that reads
      // the refreshed session reads the record too. A failed write sends no request. A refused
      // refresh token ends the session, and the read throws its own refusal. Any other failure of
      // the refresh, such as a network error, keeps the session, and the read throws that failure.
      let written: Recovery | undefined
      const latest = await context!.session
        .refresh({
          after(session) {
            // Only the session that this refusal's own refresh issued is marked recovered, so a
            // joined refresh or adopted tokens from another context keep their own recovery and
            // expiry refresh. Runs before subscribers, so the replacement read sees the mark.
            if (Session.subject(session) === Session.subject(held))
              reads.recovered.add(session)
            // Persist the successor refresh token's digest beside the commit's store writes, so
            // another instance identifies the recovered session even if the rotation write fails
            // or earlier rotations leave the list.
            if (!written || !session.refreshToken || !store) return
            const successor = Hash.sha256(
              Bytes.fromString(session.refreshToken),
              { as: 'Hex' },
            )
            try {
              return store
                .setItem(
                  key,
                  { ...written, successor },
                  { expiresAt: written.at + recoveryLife },
                )
                .catch(() => undefined)
            } catch {
              return undefined
            }
          },
          async before() {
            const recovery: Recovery = {
              at: Date.now(),
              refreshToken: Hash.sha256(Bytes.fromString(refreshToken), {
                as: 'Hex',
              }),
              refused,
            }
            await store
              ?.setItem(key, recovery, {
                expiresAt: recovery.at + recoveryLife,
              })
              .catch(() => {
                throw error
              })
            written = recovery
          },
          refreshToken,
        })
        .then(
          () => context!.session.get(),
          (failure: unknown) => {
            if (
              !(failure instanceof Accounts.RequestError) ||
              failure.code !== 'invalid_grant' ||
              context!.session.get()
            )
              throw failure
            return undefined
          },
        )
      if (!latest || latest.accessToken === held.accessToken) throw error
      return joinRead(latest)
    }

    /** The longest wait of an account read for another read of the same token, in milliseconds. */
    const readWait = 10_000

    /**
     * Runs `fn`, the read of the Tempo Account with `accessToken`, after each earlier read with the
     * token settles, also of other instances on the store: across a browser's tabs through Web
     * Locks, else through the lock of a `local` store, such as `Store.memory`. A store that
     * processes share, such as `Store.redis`, holds no such lock, so each instance reads on its own,
     * and the lock adds no round trip. A read of another token runs beside it. `fn` receives whether
     * another read can have saved the account first: with Web Locks, only after a wait for one. A
     * wait longer than `readWait`, such as behind a stalled response, reads on its own.
     */
    function readOnce<value>(
      accessToken: string,
      fn: (waited: boolean) => Promise<value>,
    ): Promise<value> {
      const key = `${context!.session.name}:account:${Hash.sha256(Hex.fromString(accessToken))}`
      const locks = SiteStorage.locks()
      // A wait that ends, such as behind a stalled response, reads on its own, as without the lock.
      let started = false
      const waited = <result>(wait: Promise<result>) =>
        wait.catch((error: unknown) => {
          if (started) throw error
          return fn(false)
        })
      const run = (waited: boolean) => {
        started = true
        return fn(waited)
      }
      // React Native has no `AbortSignal.timeout`, so a timer aborts the wait, and the timer stops
      // once the wait settles, so it never keeps a process alive.
      const bounded = <result>(
        wait: (signal: AbortSignal) => Promise<result>,
      ) => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), readWait)
        return waited(wait(controller.signal)).finally(() =>
          clearTimeout(timer),
        )
      }
      // A lone read takes the free lock at once, and reads nothing more from the store.
      if (locks)
        return locks.request(key, { ifAvailable: true }, (lock) =>
          lock
            ? run(false)
            : bounded((signal) =>
                locks.request(key, { signal }, () => run(true)),
              ),
        )
      const store = DefaultStore.get(context!.config.store)
      if (store?.local && store.lock)
        return bounded((signal) =>
          store.lock!(key, () => run(true), { signal }),
        )
      return fn(false)
    }

    /**
     * Returns the Tempo Account that the store holds beside `accessToken` on `chainId`, such as the
     * one that another instance's read saved, or `undefined`. The store is read only when
     * `readOnce` says that another read can have saved it.
     */
    async function sharedAccount(
      accessToken: string,
      chainId: number,
      waited: boolean,
    ) {
      if (!waited) return undefined
      const store = DefaultStore.get(context!.config.store)
      const [saved, selected] = await Promise.all([
        context!.session.stored().catch(() => undefined),
        // The stored selection as saved: `chain.stored` reads a selection outside the instance's
        // chains as the configured chain, of which another instance's read saved no account.
        Promise.resolve(store?.getItem(`${context!.session.name}:chain`)).catch(
          () => null,
        ),
      ])
      if (!saved || saved.accessToken !== accessToken) return undefined
      // An account saves beside the session only on the stored selection, else on the configured
      // chain, which the session's key names, so every instance on the key shares it.
      const chain = selected ?? context!.chain.configured
      if (chain !== chainId) return undefined
      return saved.account
    }

    /** Reads the account of `held`, a session without an address, as {@link withAccount} returns it. */
    async function readAccount(held: Session.Any): Promise<Session.Any> {
      // Tempo ID returns the Tempo Account only for a first-party app's access token, and the page of
      // a third-party app has no CORS grant for the read, so the read sends no request.
      if (ClientId.thirdParty(getInstance().config.clientId)) return held
      if (!Session.tempoId(held)) return held
      // The session's access token authenticates the read, so it returns the account of the
      // session's user, also on a page of another site, which sends no Tempo ID cookie. A token
      // that another DPoP key binds throws without a request, as every other request with the
      // session's token does. Only a token that expires within 5 seconds waits for the refresh of
      // `session.accessToken`. A refresh beside the read would commit a session without an
      // account, whose own read would send a second request.
      const accessToken = await (async () => {
        // A session that a refresh after a refused read issued sends the access token that Tempo ID
        // issued while it holds, also within 5 seconds of its expiry, so the read never rotates the
        // tokens a second time. An expired one refreshes, as every other session does.
        const live = reads.recovered.has(held)
          ? held.expiresAt > Date.now()
          : held.expiresAt - 5_000 > Date.now()
        if (live) {
          Api.checkBound(getInstance().config, {
            accessToken: held.accessToken,
          })
          return held.accessToken
        }
        return getInstance()
          .session.accessToken()
          .catch((error: unknown) => {
            // A sign-out or another user's sign-in during the refresh ends this read, and the
            // checks below end it, or hand it to the session that the instance holds.
            if (error instanceof Accounts.SignedOutError) return undefined
            throw error
          })
      })()
      // A sign-in can complete while the session refreshes, so the account goes only to the
      // session that the instance holds. A sign-out ends the read. A refresh commits a new
      // session, whose own read the subscriber starts, so this read joins it.
      const current = context!.session.get()
      if (!current) throw new Accounts.SupersededError()
      if (current !== held) return joinRead(current)
      if (!accessToken) throw new Accounts.SupersededError()
      // The account belongs to the chain of the read, which a switch can leave during it.
      const chainId = getInstance().chain.get()
      // Instances that share the store, such as the tabs that a browser restores at once, read the
      // account of one access token one at a time, so a later one takes the account that the first
      // one saved beside the token, and sends no request.
      const result = await readOnce(accessToken, async (waited) => {
        const shared = await sharedAccount(accessToken, chainId, waited)
        // The window of a recovery's record counts to the start of the read, so a slow refusal
        // never opens a second refresh.
        const sentAt = Date.now()
        // The read skips `account.get`, which saves the account under a hold of its own.
        // `commitAccount` saves it, so the store takes one hold.
        const read = shared
          ? { account: shared }
          : await import('../internal/Core.js')
              .catch((error: unknown) =>
                Api.unloaded(error, { noun: 'account read' }),
              )
              .then((core) =>
                core.getAccount(context!, { accessToken, chainId }),
              )
              .then(
                (account) => ({ account }),
                (error: unknown) => ({ error, sentAt }),
              )
        if ('error' in read) return read
        const { account } = read
        if (!account) return { none: true as const }
        return await commitAccount(account, { shared: !!shared })
      })
      // A refused read releases the share before its refresh, whose session reads its own account.
      if ('error' in result)
        return recover(held, { error: result.error, sentAt: result.sentAt })
      if ('none' in result) return held
      return 'other' in result ? withAccount(result.other) : result.session

      /**
       * Commits `account` under the lock that a refresh takes, onto the session that the instance
       * holds then, so it never overtakes a refresh's tokens. Another sign-in's session reads its own
       * account, outside the lock, since a refresh takes the lock.
       */
      function commitAccount(
        account: NonNullable<Session.Any['account']>,
        options: { shared: boolean },
      ) {
        return context!.session.exclusive<Settled>(async (hold) => {
          // A sign-out in this instance while the read waited ends it, and the reload never takes in
          // another context's session over that sign-out.
          if (!context!.session.get()) throw new Accounts.SupersededError()
          // The stored session can hold another context's later tokens, so the account applies to
          // those, never to this instance's earlier copy. The reads of the stored chain, and of the
          // stored session that holds a shared account, run beside it.
          const [, stored, saved] = await Promise.all([
            context!.session.reload(),
            context!.chain.stored().catch(() => undefined),
            options.shared
              ? context!.session.stored().catch(() => undefined)
              : undefined,
          ])
          // A sign-out can end the session after the reload, while the stored chain reads, so the
          // checks read the session that the instance holds now, with no await before the change.
          const latest = context!.session.get()
          if (!latest) throw new Accounts.SupersededError()
          if (addressOf(latest) || !Session.tempoId(latest))
            return { session: latest }
          // A switch during the read reads the account on its own chain.
          if (getInstance().chain.get() !== chainId) return { session: latest }
          if (
            Session.subject(latest) !== Session.subject(held) ||
            latest.accessKey?.keyAuthorization.keyId !==
              held.accessKey?.keyAuthorization.keyId
          )
            return { other: latest }
          const next = Session.from({ ...latest, account })
          // Another context, such as a tab, can select another chain in the store, which a later load
          // selects, so the account saves only beside a stored selection of the read's chain, as
          // `account.get` saves it. Otherwise only the instance holds the account, and no later write of
          // the session saves it, such as a refresh's.
          const local = stored !== chainId
          // Another instance's refresh can save new tokens without the account after the shared
          // read, so the store holds the account only if its record under the lock still has it.
          const kept =
            saved?.accessToken === latest.accessToken &&
            saved.account?.address === account.address
          await context!.session
            // The hold defers the `onSignIn` hooks until the lock releases, so a hook that takes it
            // never waits for itself.
            .change({
              hold,
              localAccount: local,
              locked: true,
              // The store holds an account that another instance saved beside the token.
              stored: local || kept,
              update: true,
            })
            .commit(next)
          return { session: next }
        })
      }
    }

    return {
      async connect(parameters = {}) {
        const { chainId, isReconnecting, withCapabilities } = parameters
        const action =
          disconnects.getSnapshot().context.announced > 0 ||
          isReconnecting === true
        disconnects.send({ type: 'action.consume' })
        if (
          chainId !== undefined &&
          !config.chains.some((entry) => entry.id === chainId)
        )
          throw new ChainNotConfiguredError({ chainId })
        // `restored` can start the first read of the store, so the call records it first.
        getInstance()
        const current = context!.session.unread()
        const previous =
          chainId === undefined
            ? undefined
            : await restored()
                .catch(rethrowRejection)
                .then(() => getInstance().chain.get())
        // The queued switch of an earlier `connect` can move the instance off the requested chain
        // before sign-in.
        const target =
          chainId === previous && !connects.getSnapshot().context.pending.length
            ? undefined
            : chainId
        // Each call starts an attempt, so a failed earlier call never selects its chain again under
        // a later call. The attempt starts before the switch, so the switch ends no earlier call.
        connects.send({
          chainId: target === undefined ? undefined : previous,
          target,
          type: 'connect.start',
        })
        const attempt = connects.getSnapshot().context.attempt

        const address = await (async () => {
          if (target !== undefined)
            await getInstance().switchChain({ chainId: target })
          return connectInstance(parameters, { current })
        })().catch(async (error: unknown) => {
          // A connection that fails, such as at a closed dialog, keeps the earlier chain, also in
          // the store, unless another switch, a new session, or a later call happened during it.
          // A sign-in that set no session, such as a redirect that left the page, continues on
          // the selected chain, which holds its pending result.
          const earlier =
            error instanceof SignInIncompleteError
              ? undefined
              : machines.earlier(connects.getSnapshot(), attempt)
          connects.send({ attempt, type: 'connect.end' })
          // The rollback replaces only the call's chain, so a switch of the instance that was still
          // queued at the failure keeps its chain.
          if (earlier !== undefined && earlier !== target)
            await getInstance()
              .switchChain({ chainId: earlier, from: target })
              .catch(() => undefined)
          throw error
        })
        connects.send({ attempt, type: 'connect.end' })
        // wagmi reads `change` only once `connect` returns. Honor a replacement or sign-out
        // that landed while the account read or a superseded sign-in settled.
        const session = context!.session.get()
        if (!session) throw new Accounts.SupersededError()
        if (
          'accessKey' in parameters &&
          parameters.accessKey &&
          !parameters.isReconnecting
        ) {
          const snapshot = getInstance().session.actor?.getSnapshot()
          if (snapshot && !InternalSession.machines.localGrant(snapshot))
            throw new Accounts.SupersededError()
        }
        const held = addressOf(session) ?? address
        disconnects.send({ action, type: 'connection.start' })
        return {
          accounts: withCapabilities
            ? [{ address: held, capabilities: {} }]
            : [held],
          chainId: getInstance().chain.get(),
        } as never
      },
      /**
       * Signs the user out with the instance's `signOut`.
       *
       * @throws {Accounts.RequestError} When the revocation receives no answer, with status 0, 429,
       *   or 5xx. wagmi then stays connected, so the app calls `disconnect` again.
       */
      async disconnect() {
        const instance = getInstance()

        disconnects.send({ type: 'signOut.start' })
        try {
          await instance.signOut()
        } catch (error) {
          // Without a session, wagmi keeps the ended session's account, so its next `disconnect`
          // revokes the refresh token. A session that a sign-in set during the sign-out stays.
          const held = context!.session.get()
          const stale = machines.stale(disconnects.getSnapshot())
          disconnects.send({ type: held ? 'signOut.finish' : 'signOut.fail' })
          if (held && stale) disconnects.send({ type: 'connection.start' })
          throw error
        }
        if (!context!.session.get()) {
          const ended = disconnects.getSnapshot().matches('settled')
          disconnects.send({ type: 'signOut.end' })
          if (
            !ended &&
            machines.needsCleanup(disconnects.getSnapshot(), subscribed())
          )
            endConnection()
          return
        }
        // A sign-in that commits during the sign-out holds a new session, which stays connected.
        const stale = machines.stale(disconnects.getSnapshot())
        disconnects.send({ type: 'signOut.finish' })
        if (stale) disconnects.send({ type: 'signOut.replaced' })
      },
      getAccounts,
      getChainId,
      async getClient(parameters = {}) {
        const chainId = parameters.chainId ?? (await getChainId())
        return ownAccount(getInstance().viem({ chainId }))
      },
      getInstance: () =>
        settle(() => getInstance() as tempoId.Instance<plugins>),
      /**
       * Returns the {@link tempoId.Provider} of the chain of `chainId`. Without `chainId`, the
       * provider follows the instance's chain at each request, and emits `chainChanged` at each
       * switch. A provider of a named chain stays on it.
       *
       * @example
       * ```ts
       * import { toHex } from 'viem'
       *
       * const provider = await connector.getProvider()
       * const signature = await provider.request({
       *   method: 'personal_sign',
       *   params: [toHex('hi'), address],
       * })
       * ```
       */
      getProvider: (parameters = {}) =>
        settle(() => getProvider(parameters.chainId)),
      id: 'tempoId',
      /**
       * Returns whether the instance holds a session that wagmi's `reconnect` connects.
       *
       * wagmi drops an error of this call, and the instance throws the refusal of a redirect only
       * once. The connector therefore emits a failed restore as wagmi's `error` before it throws.
       * The user's denial arrives as `UserRejectedRequestError`, as `connect` throws it.
       *
       * @example
       * ```ts
       * connector.emitter.on('error', (event) => console.error(event.error))
       * await reconnect(config)
       * ```
       */
      async isAuthorized() {
        refusals.calls += 1
        try {
          const session = await saved({ renew: true })
          if (!session) return false
          return !foreign(session)
        } catch (cause) {
          // A plugin's hook can reject with any value, and wagmi's `error` carries an `Error`.
          const refusal =
            cause instanceof Error
              ? cause
              : new Error('The restore of the session failed.', { cause })
          // A restore shows no prompt, so its `AbortError`, such as an aborted transaction of the
          // store, is no user's close.
          const error = Callback.denied(refusal)
            ? new UserRejectedRequestError(refusal)
            : refusal
          if (!refusals.emitted.has(cause)) {
            refusals.emitted.add(cause)
            config.emitter.emit('error', { error })
          }
          throw error
        } finally {
          refusals.calls -= 1
          if (refusals.calls === 0) refusals.emitted.clear()
        }
      },
      name: 'Tempo ID',
      onAccountsChanged,
      onChainChanged(chainId) {
        config.emitter.emit('change', { chainId: Number(chainId) })
      },
      onDisconnect,
      setup() {
        // createConfig installs its connect handler immediately before setup, before the
        // connector is visible to consumers. With no identifiable handler, retry cleanup.
        const connect = config.emitter._emitter.listeners('connect').at(-1)
        if (connect && !disconnects.getSnapshot().context.connect) {
          disconnects.send({ connect, type: 'listeners.setup' })
          trackActions(connect)
        }
        // In a browser, the instance preloads its sign-in as it is created. A server render creates
        // none, since it has no page origin for the client ID. wagmi does not await `setup`, so a
        // failed creation, such as for a duplicate plugin, throws again at the first call instead.
        if (source.eager || typeof document !== 'undefined')
          try {
            getInstance()
          } catch {}
        return Promise.resolve()
      },
      /**
       * Selects the config's chain of `chainId` through the instance's `switchChain`, and returns
       * it. wagmi's `switchChain` calls it. The connector emits wagmi's `change` at each switch of
       * the instance's chain, also one through the instance itself, so wagmi follows it. On a
       * chain where the session holds no access key, the first transaction opens the dialog for
       * one.
       *
       * @throws {ChainNotConfiguredError} For a chain outside the config's `chains`.
       *
       * @example
       * ```ts
       * import { switchChain } from '@wagmi/core'
       * import { tempoModerato } from 'viem/tempo/chains'
       *
       * await switchChain(config, { chainId: tempoModerato.id })
       * ```
       */
      switchChain: (parameters) => switchChain(parameters.chainId),
      type: 'tempoId',
    }
  }
}

/** The state machines that this module runs. */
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
          /** Another session replaced the instance's, or it ended. A token refresh sends none. */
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
   * here. Another change of the session ends them. If a sign-in set a new session during the last
   * sign-out, `replaced` holds until wagmi's `disconnect` removes the connection, which then connects
   * the session again.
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
   * | `replaced`   | Follows a new session until wagmi's `disconnect` removes it    |                       |
   */
  export const disconnect = setup({
    actions: {
      /** Counts actions that have not yet entered the connector. */
      announce: assign((args) => ({ announced: args.context.announced + 1 })),
      /** Claims the announcement before any validation or async work that can reject. */
      consume: assign((args) => ({
        announced: Math.max(0, args.context.announced - 1),
      })),
      /** Counts a sign-out that settled. */
      finish: assign((args) => ({ runs: args.context.runs - 1 })),
      /** Tracks each config by its callbacks, not by when its connector promise settled. */
      register: assign((args) => {
        assertEvent(args.event, 'listeners.register')
        const { active, handler } = args.event
        const others = args.context.handlers.filter(
          (entry) =>
            entry.connect !== handler.connect &&
            (active.includes(entry.connect) ||
              active.includes(entry.disconnect)),
        )
        return {
          awaiting: Math.max(
            0,
            args.context.awaiting - Number(args.event.action),
          ),
          handlers: [...others, handler],
        }
      }),
      /** Acknowledges that wagmi removed this connection. */
      remove: assign({ removed: true }),
      /** The connection of a new session has not been removed. */
      replace: assign({ removed: false }),
      /** A new connection has not been removed. */
      reset: assign((args) => {
        assertEvent(args.event, 'connection.start')
        return {
          awaiting: args.context.awaiting + Number(args.event.action === true),
          removed: false,
        }
      }),
      /** Records wagmi's connect handler before consumers can subscribe. */
      setup: assign((args) => {
        assertEvent(args.event, 'listeners.setup')
        return { connect: args.context.connect ?? args.event.connect }
      }),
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
    context: {
      announced: 0,
      awaiting: 0,
      connect: undefined,
      handlers: [],
      removed: false,
      runs: 0,
    },
    id: 'disconnect',
    initial: 'idle',
    on: {
      'action.announce': { actions: 'announce' },
      'action.consume': { actions: 'consume' },
      'connection.removed': { actions: 'remove' },
      'connection.start': { actions: 'reset' },
      'listeners.register': { actions: 'register' },
      'listeners.setup': { actions: 'setup' },
      'signOut.replaced': { actions: 'replace' },
    },
    states: {
      clearing: {
        on: {
          'connection.start': { actions: 'reset', target: 'signingOut' },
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
          'connection.start': { actions: 'reset', target: 'connected' },
          'session.change': { guard: 'addressed', target: 'idle' },
          'session.clear': { target: 'lapsed' },
          'signOut.start': { actions: 'start', target: 'clearing' },
        },
        tags: ['resumable'],
      },
      held: {
        on: {
          'connection.start': { actions: 'reset', target: 'connected' },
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
          'connection.start': { actions: 'reset', target: 'connected' },
          'signOut.replaced': { actions: 'replace', target: 'replaced' },
          'signOut.start': { actions: 'start', target: 'clearing' },
        },
      },
      lapsed: {
        on: {
          'connection.start': { actions: 'reset', target: 'connected' },
          'session.change': { guard: 'addressed', target: 'idle' },
          'signOut.start': { actions: 'start', target: 'clearing' },
        },
        tags: ['resumable'],
      },
      replaced: {
        on: {
          'connection.start': { actions: 'reset', target: 'connected' },
          'session.end': { target: 'lapsed' },
          'session.expire': { target: 'expired' },
          'signOut.start': { actions: 'start', target: 'signingOut' },
        },
      },
      settled: {
        on: {
          'connection.start': { actions: 'reset', target: 'signingOut' },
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
      /** Announced actions whose delegates have not entered the connector. */
      announced: number
      /** Successful config delegates whose results can still install handlers. */
      awaiting: number
      /** Wagmi's initial connect handler, if setup observed it. */
      connect: (() => void) | undefined
      /** The callbacks of the configs that use this connector. */
      handlers: readonly Handlers[]
      /** Whether wagmi received the disconnect and its handler no longer follows it. */
      removed: boolean
      /** The sign-outs of `disconnect` in progress. */
      runs: number
    }

    /** An event of a connector. */
    type Event =
      | {
          /** Wagmi announced an action, or its delegate entered the connector. */
          type: 'action.announce' | 'action.consume'
        }
      | {
          /** Whether a config action registered this pair, rather than its setup callback. */
          action: boolean
          /** The current connect and disconnect listeners of the shared emitter. */
          active: readonly object[]
          /** The callbacks of the config that registered. */
          handler: Handlers
          /** A possible config handler subscribed to disconnect. */
          type: 'listeners.register'
        }
      | {
          /** The handler that wagmi installed before setup. */
          connect: () => void
          /** Setup observed wagmi's connect handler. */
          type: 'listeners.setup'
        }
      | {
          /** Wagmi received the disconnect and its handler no longer follows it. */
          type: 'connection.removed'
        }
      | {
          /** Whether the connector returned a result for an identified config action. */
          action?: boolean | undefined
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
          /** The sign-out of a `disconnect` call resolved beside a new session, which wagmi removes. */
          type: 'signOut.replaced'
        }
      | {
          /** A `disconnect` call started its sign-out. */
          type: 'signOut.start'
        }

    /** A config's stable callback identities. */
    type Handlers = {
      /** The setup callback that the config removes when connecting. */
      connect: object
      /** The callback that follows the active connection. */
      disconnect: object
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

  /** Returns whether wagmi still needs cleanup, including when it reinstalled its handlers after removal. */
  export function needsCleanup(
    snapshot: disconnect.Snapshot,
    following: boolean,
  ) {
    return !snapshot.context.removed || following
  }

  /**
   * Returns whether `disconnect` ended beside a new session, so wagmi removes its connection, and the
   * session connects again.
   */
  export function replaced(snapshot: disconnect.Snapshot) {
    return snapshot.matches('replaced')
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
