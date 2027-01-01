/**
 * The plugin of the Viem client: `accounts.viem`, a client whose account follows the instance's
 * session, which a call configures for another chain, a fixed session, or other client options.
 * @module
 */
import { Address } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import {
  type BaseError,
  type Chain,
  type Client,
  concat,
  custom,
  defineChain,
  encodeErrorResult,
  formatUnits,
  http,
  isHash,
  keccak256,
  type LocalAccount,
  maxUint256,
  numberToHex,
  parseUnits,
  RpcRequestError,
  type Transport,
} from 'viem'
import { call, getTransaction, getTransactionReceipt } from 'viem/actions'
import {
  Abis,
  type Account,
  Actions,
  Addresses,
  createClient,
  ExecutionError,
  type KeyAuthorizationManager,
  withRelay,
} from 'viem/tempo'
import {
  tempo,
  tempoDevnet,
  tempoLocalnet,
  tempoTestnet,
} from 'viem/tempo/chains'
import {
  type ActorRefFrom,
  assertEvent,
  assign,
  createActor,
  enqueueActions,
  type EventObject,
  fromCallback,
  fromPromise,
  type SnapshotFrom,
  sendTo,
  setup,
  spawnChild,
  stopChild,
  waitFor,
} from 'xstate'
import type * as AccessToken from '../AccessToken.js'
import type * as Accounts from '../Accounts.js'
import {
  AccessKeyRequiredError,
  RequestError,
  SignedOutError,
  SupersededError,
} from '../Accounts.js'
import * as AccessKey_internal from '../internal/AccessKey.js'
import type * as Actions_accounts from '../internal/Actions.js'
import * as Api from '../internal/Api.js'
import * as BackendOperations from '../internal/BackendOperations.js'
import * as Clock from '../internal/Clock.js'
import * as InternalSession from '../internal/Session.js'
import * as DefaultStore from '../internal/DefaultStore.js'
import * as GuestKey from '../internal/GuestKey.js'
import * as Renewal from '../internal/Renewal.js'
import * as Signal from '../internal/Signal.js'
import * as SignIn from '../internal/SignIn.js'
import type { Payment } from '../internal/Payment.js'
import * as ViemSettings from '../internal/ViemSettings.js'
import * as WebLock from '../internal/WebLock.js'
import * as Retry from '../internal/viem/Retry.js'
import * as Token from '../internal/viem/Token.js'
import * as Signer from '../internal/Signer.js'
import type * as Verify from '../internal/viem/Verify.js'
import type * as Permissions from '../Permissions.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'
import type { Store } from '../Store.js'
import type { device } from './device.js'

/**
 * The access key of the session on the client's chain expired, so the transaction did not reach the
 * node. On a page whose retry renews the access key, a fill or an estimate of its transaction throws
 * it before the request, and so does the signature of a transaction whose fields are all given. The
 * retry of a transaction renews the access key, then sends again. A call that sends no transaction,
 * such as `estimateGas`, rejects with it. Match it by `name`.
 */
export class AccessKeyExpiredError extends Error {
  override readonly name = 'Plugins.viem.AccessKeyExpiredError'

  constructor() {
    super(
      'The access key expired, so the transaction did not send. Sign in again for a new access key, then send it again.',
    )
  }
}

/**
 * The instance's session changed to another user or Tempo Account while a transaction of the
 * client's account was prepared, so the transaction did not send. The preparation filled it for the
 * account of the earlier session. Match it by `name`.
 */
export class AccountChangedError extends Error {
  override readonly name = 'Plugins.viem.AccountChangedError'

  constructor() {
    super(
      'The session changed to another account while the transaction was prepared, so the transaction did not send. Send it again.',
    )
  }
}

/**
 * No passkey of the user owns the configurable account of a coordinated transaction, so the
 * transaction did not send. A call that names no `owner`, such as an approval by `hash` alone,
 * throws it when the user's Tempo Account holds no passkey owner, or none that the configuration
 * names. Match it by `name`.
 */
export class OwnerRequiredError extends Error {
  override readonly name = 'Plugins.viem.OwnerRequiredError'

  constructor() {
    super(
      "No passkey of the user owns the account. Pass the owner that approves the transaction as `owner`, or sign in as one of the account's owners.",
    )
  }
}

/**
 * Marks only an abort that ended a payment before its send, never a transport failure with the same
 * reason.
 */
class PaymentAbortError extends Error {
  override readonly name = 'Plugins.viem.PaymentAbortError'
  /**
   * The reason of the signal, which can be any value. It is no `cause`, since Viem reads the code and
   * the data of each cause, which fails for `null`, and takes code 4 for a send that the node accepted.
   */
  readonly reason: unknown

  constructor(options: { reason: unknown }) {
    super('The payment stopped before its send.')
    this.reason = options.reason
  }
}

/**
 * The sign-in for a new access key returned another user or Tempo Account, so the transaction did
 * not send. A transaction whose retry signed in for a new access key throws it. A retry also throws
 * it once the session holds another user or account than the transaction started with, and outside
 * a page for a session that names an organization, which the device grant cannot name. The
 * instance keeps its session. Its `cause` is the transaction's error. Match it by `name`.
 */
export class RetryAccountError extends Error {
  override readonly name = 'Plugins.viem.RetryAccountError'
  /** The failure that the sign-in resolves: `accessKey` or `limit`. */
  readonly kind: Retry.Kind

  constructor(options: { cause: unknown; kind: Retry.Kind }) {
    super(
      'The sign-in for a new access key returned another account. The transaction did not send. Sign in with the same account, then send it again.',
      { cause: options.cause },
    )
    this.kind = options.kind
  }
}

/**
 * The user closed the screen that a failed transaction showed, so the transaction did not send. A
 * transaction whose retry the user ended throws it: a close of the deposit page before a deposit,
 * **Continue to** the app without one, a close or a denial of the sign-in for a new access key, or,
 * outside a page, a denial of the retry's device code. Its `cause` is the transaction's error. The
 * same transaction, sent again, retries. Match it by `name`. A denial on the page for a session of an
 * organization keeps Tempo ID's `Accounts.RequestError`, since a non-member's refusal has the same form.
 */
export class RetryClosedError extends Error {
  override readonly name = 'Plugins.viem.RetryClosedError'
  /** The failure that the screen resolves: `accessKey`, `balance`, or `limit`. */
  readonly kind: Retry.Kind

  constructor(options: RetryClosedError.Options) {
    const messages = options.denied
      ? deniedMessages[options.denied]
      : closedMessages
    super(
      `${messages[options.kind]} The transaction did not send. Send it again to retry.`,
      { cause: options.cause },
    )
    this.kind = options.kind
  }
}

export declare namespace RetryClosedError {
  type Options = {
    /** The transaction's error. */
    cause: unknown
    /**
     * Where the user denied the retry, in place of a close of its screen: `device` for its device
     * code outside a page, and `page` for Tempo ID's page in the dialog. Absent for a close.
     */
    denied?: 'device' | 'page' | undefined
    /** The failure that the screen resolves. */
    kind: Retry.Kind
  }
}

/**
 * Returns the plugin of the Viem client, which adds `viem`, and the default client's actions and
 * action groups to the instance itself, such as `accounts.token.transferSync()`,
 * `accounts.sendTransaction()`, and `accounts.signMessage()`. `accounts.viem` is the default
 * client: a Tempo client from `viem/tempo`, on the instance's chain, with its transport, and an
 * account that follows the instance's session. Each sign-in sets the account, and a sign-out
 * empties it, so no Viem action passes `account`. `accounts.viem({ … })` returns a client with
 * overrides, such as another chain, or a fixed `session` for one request on a backend.
 *
 * Without options, the clients use Tempo's chains and their own RPC. The plugin takes options, or a
 * function that returns the options of a chain by its ID, such as for a transport of each chain.
 * The options are those of `createClient` from `viem/tempo` but `account`, `chain`, and `testnet`,
 * such as `feeToken` and `transport`, and those of `viem.Options`. A chain ID is valid when it
 * names a Tempo chain, or when its options name a `chain` of that ID.
 *
 * Each action of the instance reads the default client. The client's settings stay on
 * `accounts.viem` alone: its `account`, `chain`, `transport`, and `extend`, since
 * `accounts.account` is the instance's own. Viem's standalone actions take the client, such as
 * `signMessage(accounts.viem, { message })`.
 *
 * The access key signs transactions, messages, and typed data, on a page or not, also before its
 * first transaction registers it on the chain. A session without an access key that signs on the
 * client's chain signs messages and typed data through the account's passkey. Such a session holds
 * no access key there, holds another app's access key, or holds an expired access key beside a live
 * one on another chain. A fixed session always signs with its access key. A signature of a message
 * or typed data reads nothing from the chain. If no owner signs alone, such as passkeys below the threshold, the
 * signature throws `Accounts.AccessKeyRequiredError`. A transaction of such a session throws it
 * before the node receives a fill, also through a standalone action, such as
 * `Actions.token.transferSync`. A prepare or an estimate of it still fills. A session of a user
 * without a Tempo Account, such as a new user's sign-in with `accessKey: false`, throws it at each
 * read of the client's account.
 *
 * A session without its account, such as after a dialog's sign-in, reads the account at the owner's
 * first signature, with the access token that `session.accessToken` returns. A token that holds for
 * over 5 seconds serves the read while its refresh runs beside it. On a page, without a live token,
 * or for a DPoP token that the instance's `dpop` key does not bind, the read sends the session
 * cookie. Elsewhere, the signature throws the error of `session.accessToken`.
 *
 * An access key signs a message or typed data in a keychain envelope for the Tempo Account, which
 * `accounts.verifyMessage` and `verifyTypedData` verify. The Viem guide describes
 * it under "Sign a message as the Tempo Account". A verifier accepts that signature only while the
 * chain holds the access key. So the access key's first transaction, which registers it, goes
 * before a signature that a verifier checks. `verifyHash`, `verifyMessage`, and `verifyTypedData`
 * take the user's `accessToken` for the app, and count a live access key's signature only
 * when the token names the access key. Each returns `false` for the zero address, which signs
 * nothing, as `verifySiweMessage` does for a message that names it. `verifySiweMessage` takes no
 * token, so it returns `false` for an access key's signature.
 *
 * A transaction of an access key whose node fills its nonce, and that starts while another
 * transaction of the same account is in flight in the instance, takes an expiring nonce, as Viem's
 * own transactions do within one turn of the event loop. Where Web Locks exist, a transaction that
 * takes the protocol nonce while another tab of the origin prepares or sends one with it waits until
 * that send settles, or until a refusal ends it, for at most 35 seconds. It then fills the next
 * nonce, so the two keep their order. On a `Store.file`, also the default store of a `cli:` client
 * ID, the transactions of several processes, such as two runs of a CLI, wait for each other in the
 * same way. A transaction with a fee payer does not wait.
 * A client of a fixed `session` takes an expiring nonce for each such transaction that attaches no key authorization, since another
 * instance, such as that of another request of a Worker, can send for the session at once. Outside
 * a page, so does each client of an instance with `shared`, such as one of several processes on
 * `Store.postgres`. On a `store` with `lock`, a sent transaction that attaches it takes one too. A transaction with an
 * `owner`, a later `validAfter`, or a `validBefore` past 300 seconds takes none of these.
 * Concurrent requests of a server for one session thus each land, without a request more, once the
 * chain registered the access key. On a `store` with `lock`, the first requests of the access key
 * each land too. Expiring nonces put no order on transactions, so a transaction
 * of such a client that depends on an earlier one waits for that one's receipt, as
 * `token.transferSync` and the other synchronous actions do.
 *
 * The access key attaches its key authorization to transactions until the chain registers the
 * access key. While a transaction of the instance attaches it, the fill of another that attaches it
 * waits until the first transaction's receipt or failure, for up to 5 seconds. So does the fill of
 * another instance on a `store` with `lock`, or of another tab where Web Locks exist. After an
 * asynchronous send, such as `sendTransaction`, the waiting fill of the same instance reads that
 * receipt itself. A fill that no signature follows within 1 second, such as a preview, holds no
 * later fill. Once the first lands, the second fills without the key authorization. After the wait, a transaction with an expiring
 * nonce, such as an MPP charge, reads the mark of the access key in the store. For any other, the
 * node refuses the fill as registered, and Viem fills it again. A receipt of a transaction that attaches
 * it, or a fill that the node refuses for a registered access key, marks the access key in the
 * instance and in its `store`, or else in the `store` of `backend({ store })`. With `connect` and
 * `FinalizationRegistry`, other instances on the store that hold the access key receive the mark. The next
 * transaction of the session after a synchronous send, such as `token.transferSync`, and of a
 * restored or refreshed session, then attaches no key authorization that the node refuses. A client
 * of a session, such as `accounts.viem({ session })` on a new instance of a backend, starts the
 * read of the mark in `store`, and its first transaction waits for that read. Only a refusal of
 * a fill, an estimate, or a send because the chain does not hold the access key, such as after a
 * reset of a local chain, deletes the mark. After such a refusal of a fill, the transaction fills
 * once more with the key authorization, and sends. After such a refusal of an estimate or a send, the
 * next transaction attaches it. Any other failure keeps the mark. A sign-out, or a sign-in with
 * another access key, deletes the mark of each access key that leaves the instance's session, since
 * the instance never reads it again.
 *
 * `accessKey.revoke` and `accessKey.updateLimit`, and their `Sync` forms, are Viem's own, and need
 * the account's owner as `account`, since the chain refuses keychain changes from an access key.
 * The `dialog` plugin's `revokeAccessKey` and `updateAccessKey` change the app's own access key on
 * Tempo ID's approval page instead.
 *
 * On a page, a transaction of the session's access key that the node refuses for a low balance, a
 * spent limit, or an access key that the chain does not hold shows Tempo ID's screen that fixes it,
 * then sends again, unless `retry` turns it off. An expired access key first renews through the
 * browser's Tempo ID session, with no screen, while the session's status is `reauthorizing`. If the
 * session's account names a passkey as its owner, the screen shows at once in that status.
 * Without a matching account, the screen shows at once if every owner signed the access key with a passkey. With
 * that retry, the node receives no transaction of
 * an expired access key that this app holds. Outside a page, a transaction of an access key that
 * this app holds on the client's chain, and that expired, rejects before the node receives it, with
 * `Accounts.SignedOutError`, or `Accounts.AccessKeyRequiredError` while an access key on another
 * chain keeps the session. The rejection starts a read of the session, which empties an expired
 * session, so the status changes to `signedOut`. Outside a page, a read of the client's account
 * throws `Accounts.SignedOutError` once the status is `signedOut`, so a standalone Viem action, such as
 * `Actions.token.transferSync(accounts.viem, …)`, rejects with it too. Outside a page, an instance with the `device`
 * plugin, such as a CLI's, retries a low balance and a spent limit through `device.request`, whose
 * `onCode` shows the code.
 *
 * On a page, Tempo ID's payment page sends a `token.transfer` or `token.transferSync` of the default
 * client for a session whose access keys sign no transaction here, and that no sign-in renews: a
 * session without an access key, or one whose access key on the client's chain belongs to another
 * app. The user approves the transfer on the page, Tempo ID's sponsor pays the fee, and the action
 * returns what Viem's own returns. Only `amount`, `memo`, `to`, and `token` apply. A call with
 * `account` or `from`, a client of a fixed `session`, and `Actions.token.transfer(client, …)` are
 * Viem's own. `accounts.pay` sends its transfer with the session's access key in place of the
 * page, if the access key signs on the chain and its limits hold the amount. On a page, a low balance
 * opens the deposit page, unless `retry` turns off `balance`, and the access key sends again once
 * the deposit arrives. With `session`, such
 * as on a backend, the access key of that session sends it. Without `relay`, the
 * limit of the fee token must also hold 0.1 for the fee: `feeToken` or the chain's, else the payment's token if
 * it is a `USD` stablecoin other than MACH. A sponsoring `transport` counts as
 * no relay. Outside a page, the access key sends any amount below the whole limit, also up to it
 * with `relay`, a `transport`, or a fee token of another limit. If the `relay` route refuses to pay
 * the fee, a payment of the whole limit sends no transaction. With the `device` plugin, it also sends an amount
 * above the limit, and the retry of the spent limit raises it. A transfer that the chain reverts
 * since its fee spent the rest of the limit, such as one of the whole limit, retries in the same way.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { email, viem } from 'accounts/plugins'
 * import { http } from 'viem'
 * import { Addresses } from 'viem/tempo'
 *
 * const accounts = Accounts.create({
 *   // The ID of the app's first-party registration. Only a first-party app signs in with `email`.
 *   clientId: 'example-app',
 *   plugins: [
 *     email(),
 *     // A function returns the options of each chain. `viem()` uses each chain's own RPC.
 *     viem((chainId) => ({ transport: http(`https://rpc.example/${chainId}`) })),
 *   ],
 * })
 *
 * await accounts.email.signIn({ code, email: address })
 * const { receipt } = await accounts.token.transferSync({
 *   amount: 10_000n,
 *   to: '0x…',
 *   token: Addresses.ousd,
 * })
 * ```
 */
export function viem(options: viem.Options | viem.Resolver = {}) {
  /** Returns the options of the chain of `chainId`. */
  const resolve = (chainId: number) =>
    typeof options === 'function' ? options(chainId) : options
  // Only a page shows Tempo ID's screens, which fix a transaction that the node refuses.
  const page = typeof document !== 'undefined'

  // The `session.accessToken` and `session.fetch` of each instance, by its configuration, which
  // `extend` sets. The relay route's requests send through them, so they refresh, wait, check the
  // DPoP binding, and refresh once at a refusal of the access token, as `session.fetch` does.
  const sessions = new WeakMap<
    Accounts.Config,
    {
      accessToken: () => Promise<string>
      fetch: (
        parameters: Actions_accounts.fetch.Parameters &
          Pick<Actions_accounts.fetch.Options, 'onSend'>,
      ) => Promise<Response>
    }
  >()
  // The `device.request` of each instance with the `device` plugin, which `extend` sets. Outside a
  // page, the retry shows the code of its device grant through it.
  const deviceRequests = new WeakMap<
    Accounts.Config,
    NonNullable<Devices['device']>['request']
  >()
  // The sender of each instance's payments, by its configuration, which `actions` sets. The `pay`
  // hook reads it, so `accounts.pay` sends with the access key of the session, or of its fixed
  // `session`, where it can.
  const senders = new WeakMap<Accounts.Config, Sender>()

  /** Wires `instance`'s session and device hooks for relay auth and off-page retries. */
  function attachInstance(instance: Accounts.Accounts) {
    if (instance.session)
      sessions.set(instance.config, {
        accessToken: instance.session.accessToken,
        // The page's form of `session.fetch`, which every instance with a session holds.
        fetch: instance.session.fetch as (
          parameters: Actions_accounts.fetch.Parameters,
        ) => Promise<Response>,
      })
    const devices = instance as unknown as Devices
    if (devices.device)
      deviceRequests.set(instance.config, devices.device.request)
  }

  const plugin = Plugin.from({
    actions: (context) => {
      const { config } = context

      /** Returns the chain of `chainId`: its options' `chain`, or Tempo's chain of that ID. */
      function chainOf(chainId: number) {
        const { chain } = resolve(chainId)
        if (chain?.id === chainId) return chain
        return defaultChains.find((entry) => entry.id === chainId)
      }

      // The wagmi plugin's config holds Tempo's chains, and the instance's chain when it is another.
      const tempoChains = defaultChains.map((entry) => chainOf(entry.id)!)
      const instanceChain = chainOf(context.chain.configured)
      const chains = (instanceChain &&
      !tempoChains.some((entry) => entry.id === instanceChain.id)
        ? [instanceChain, ...tempoChains]
        : tempoChains) as unknown as readonly [Chain, ...Chain[]]
      // The account of each session on each chain, so a client rebuilds no access key at each read.
      const accounts = new Map<
        number,
        WeakMap<Session.Any, LocalAccount | undefined>
      >()
      // The account of `current` for each page's client whose retry renews an expired access key.
      const renewing_accounts = new WeakMap<LocalAccount, LocalAccount>()
      // The accounts that `bind` returned, which sign the transactions whose preparation read them,
      // and the session that each was bound in.
      const bounds = new WeakMap<object, Session.Any>()
      // The accounts that `pin` returned, which keep a retried send on its granted access key
      // even if a later retry commits another access key for the same user and account.
      const pinned = new WeakMap<object, Session.Any>()
      // The retry of the plugin's clients, whose transports mark the refusals that it retries.
      const retry = Retry.create()
      // The fix in progress for each screen, which concurrent failures that the screen resolves share:
      // a deposit of one token on one chain, or one sign-in on one chain.
      const fixes = new Map<string, machines.screen.Actor>()
      // The failure that each screen resolves, the account of its deposit, and, outside a page, the
      // balance that its deposit reaches.
      const resolving = new WeakMap<machines.screen.Actor, Screen>()
      // The sends that each retry lets an access key send again, until each settles. A check of a
      // spent limit reads the chain after them, and a sign-in commits the access key that replaces
      // theirs only after them, so none signs with an access key that its check did not read.
      const resends = Retry.resends()
      // The clients without overrides beyond `chainId`, one for each chain.
      const clients = new Map<number, viem.Client>()
      // The refusals of `refuse` for the instance's session, whose call's rejection starts the read
      // of the session.
      const lapses = new WeakSet<Error>()
      // Each refusal of `refuse`, and each abort of a payment before its send. No node answered them,
      // and a fill that rejects with one ends the preparation.
      const refusals = new WeakSet<Error>()
      // The verifier of the app's access tokens, loaded and built at the first verification that
      // names one, so a page's bundle holds no token verifier. Its options are those of the
      // instance's chain. A failed load, such as offline, lets the next verification try again.
      let verifier: Promise<AccessToken.create.ReturnType> | undefined
      const tokens = () =>
        (verifier ??= import('../AccessToken.js')
          .then((module) =>
            module.create(
              config,
              resolve(context.chain.configured).accessTokens,
            ),
          )
          .catch((error: unknown) => {
            verifier = undefined
            throw error
          }))
      // The access keys that the chain registered, by chain, account, and access key, each with the
      // limits that a change of the access key set. Each session and each restore builds a new
      // account, whose own manager attaches the authorization again, which the node refuses. The
      // store keeps the entries across page loads.
      const registrations = new Map<string, Registration['limits']>()
      // The registrations that a transaction of this instance made, or that another instance marked
      // while a fill of this one waited for the store's lock. A fill that waited for its hold trusts
      // them without the node. An older mark of the store can be stale, such as after a reset of a
      // local chain, so the node decides a fill that carries an authorization that only it covers.
      const registeredHere = new Set<string>()
      // The function that posts each registration that the instance follows to the other instances
      // on the store, by registration. It holds the instance's listener, which the store holds weakly.
      const posts = new Map<string, (message: unknown) => void>()
      // The store reads of registration marks in progress, by registration, which `hydrate` starts
      // when a client of the session is created, and which the access key's next fill awaits.
      const reads_mark = new Map<string, Promise<void>>()
      // The registrations whose latest store read found no mark, with the milliseconds that the read
      // took. A mark that a later read finds is thus new, and not one from before a reset of a local
      // chain.
      const absent = new Map<string, number>()
      // The marks of a restored session that a fill read before the session's status left
      // `pending`. A fill reads each once, so a mark that `forget` dropped stays dropped, also
      // while the deletion from the store runs or after it failed.
      const restored = new Set<string>()
      // On a backend, the marks live in the backend plugin's store, which replicas and the instances
      // of other requests share, also when the instance has a store of its own process.
      const store = () =>
        ((config as Record<symbol, unknown>)[BackendOperations.store] as
          | Store
          | undefined) ?? DefaultStore.get(config.store)
      // The signed transactions that attach a key authorization, by their serialized form, with the
      // registration that each makes once it lands.
      const attaching = new Map<
        string,
        Registration & { accessKey: Address.Address }
      >()
      // The signed transactions whose authorization a mark kept off, by their serialized form, with
      // the name of that mark, so a refused send drops a stale mark.
      const omitting = new Map<string, string>()
      // The registrations whose mark kept the authorization off a fill, by chain, account, and
      // access key, so a refused request drops a stale mark, such as after a reset of a local chain.
      const unattached = new Set<string>()
      // The registrations whose authorization a fill carried and the node refused as registered, so
      // Viem's recovery reads the authorization again, and removes it from the fill.
      const recovering = new Set<string>()
      // The authorization of each registration that Viem removed, so the recovery of a later fill
      // that carried it, and that waited for the transaction that registered it, reads it again.
      const removed = new Map<
        string,
        NonNullable<
          Awaited<
            ReturnType<KeyAuthorizationManager.KeyAuthorizationManager['get']>
          >
        >
      >()
      // The payment in progress whose transaction carries the authorization of each registration,
      // which `turn` returns: when its turn expires, and the promise that settles at its end.
      const carrying = new Map<string, Turn>()
      // The payment of each fill, and the hold of its latest charge. The charge of another challenge
      // of that request can take over the hold, but another request, also of the same signal, cannot.
      const payments = new WeakMap<object, object>()
      const paymentHolds = new WeakMap<object, machines.hold.Context>()
      // The hold of each registration whose fill carries its authorization, until the chain registers
      // it. Of two transactions that carry one authorization at once, the node keeps one, so the
      // next fill waits, and then fills without it.
      const filling = new Map<string, machines.hold.Actor>()
      // The registration of each asynchronous send that carries an authorization, by its hash, until
      // a read of its receipt shows whether the chain applied it.
      const landing = new Map<string, Registration>()
      // The registrations whose waiting fills read the receipt of such a send, so they share one read.
      const confirming = new Set<string>()
      // The count of fills of each registration that wait for its hold, so the reads of the receipts
      // end once none waits.
      const waiters = new Map<string, number>()
      // The hashes whose receipt read of {@link confirm} is in flight, so no hash has two at once.
      const reading = new Set<string>()
      // The hold of the latest fill of each registration that carries its authorization, with the
      // name of its transaction by nonce and calls, which the transaction's signature takes. A
      // later fill replaces the entry, so a slow signature of an earlier fill names no hold.
      const filled = new Map<string, { hold: number; key: string }>()
      // The transactions in flight of each access key's account, by account, as the expiry of each:
      // from the start of its preparation until its send settles. A send that never follows, such as
      // of a prepared request that the app never sends, leaves its entry until it expires.
      const sending = new Map<string, readonly Sending[]>()
      // The fills whose expiring nonce and deadline `coordinate` chose, by the name that
      // `deadlineName` returns, so a second fill of one starts its deadline again.
      const expiring_filled = new Set<string>()
      // The account of each signed transaction of an access key, whose send ends its entry in
      // `sending`, and the name of its claim if it takes the protocol nonce, which its send ends too.
      const senders_signed = new Map<
        string,
        { address: string; claim: NonceClaim | undefined }
      >()
      // The access key that signed each transaction, by the signed transaction, then by its hash once
      // the node took it. A revert reads the limit of that access key.
      const signers = new Map<string, string>()
      // The claim of each account's protocol nonce among the instances of the origin, by the name
      // that `claimName` returns, which the instance's transaction that takes that nonce holds until
      // its send settles.
      const claims = new Map<string, machines.claim.Actor>()
      // The claim of each transaction that took one, and its nonce, by its holder, until its signature
      // or its refusal. Only that transaction's send ends the claim, and not one of an explicit nonce.
      const claimants = new Map<symbol, { claim: NonceClaim; nonce: string }>()

      /**
       * Adds a transaction of the account `address` to `sending`. Returns its entry, and whether
       * another transaction of the account is in flight.
       */
      function startSend(address: string) {
        const now = Date.now()
        const live = (sending.get(address) ?? []).filter(
          (entry) => entry.expiresAt > now,
        )
        // The oldest account goes first, so a long-running backend holds a bounded map.
        if (!sending.has(address) && sending.size >= registeredLimit)
          sending.delete(sending.keys().next().value!)
        const entry: Sending = { expiresAt: now + sendLimit }
        sending.set(address, [...live, entry])
        return { concurrent: live.length > 0, entry }
      }

      /**
       * Removes `entry`, of a transaction of the account `address`, from `sending`. It changes nothing
       * once the entry is gone, such as after its expiry.
       */
      function dropSend(address: string, entry: Sending) {
        const rest = (sending.get(address) ?? []).filter(
          (other) => other !== entry,
        )
        if (rest.length > 0) sending.set(address, rest)
        else sending.delete(address)
      }

      /**
       * Removes the earliest transaction of the account `address` that took no claim from `sending`.
       * One that took a claim removes its own entry.
       */
      function endSend(address: string) {
        const entry = sending.get(address)?.find((entry) => !entry.claimed)
        if (entry) dropSend(address, entry)
      }

      /**
       * Ends the claim of the protocol nonce that `request` took, and its entry in `sending`, once a
       * refusal ended its preparation. No signature and no send follows, so another instance of the
       * origin waits no longer. The claim stays while another transaction of the instance holds it, and
       * while an earlier preparation of a prepared request can still send, unless
       * `options.prepared`. A request without a claim changes nothing.
       */
      function abandon(
        request: Prepare.Request,
        options: {
          /** Whether it also ends the claim of an earlier preparation, which an abort ends too. */
          prepared?: boolean | undefined
        } = {},
      ) {
        const { account, [claimOf]: claim } = request
        if (!claim || typeof account?.address !== 'string') return
        if (claim.prepared && !options.prepared) return
        dropSend(account.address.toLowerCase(), claim.entry)
        claimants.delete(claim.holder)
        claims
          .get(claim.name)
          ?.send({ holder: claim.holder, type: 'fill.refused' })
      }

      /**
       * Claims the protocol nonce that `name`, of `claimName`, stands for, once no other instance
       * of the origin, such as that of another tab, holds it. Instances share no `sending`, and the
       * node gives the fills of two tabs one protocol nonce, so it refuses the second send. The other
       * instance's claim ends once its send settles, so the fill then reads the next nonce, and the
       * transactions keep their order. The claim is a Web Lock, so it adds no request. A wait for a
       * holder past {@link claimLimit}, such as a suspended tab, ends, and the fill starts without the
       * claim. On a `Store.file`, the claim takes the file's lock too, so two processes, such as two
       * runs of a CLI, wait for each other. Without either lock, such as on a Worker, no instance
       * claims. Returns the claim, whose `holder` stands for the transaction. An abort of
       * `signal` ends the wait and the claim, and rejects.
       */
      async function claim(
        name: string,
        signal: AbortSignal | undefined,
      ): Promise<Omit<NonceClaim, 'entry'>> {
        const taken = { holder: Symbol('holder'), name }
        const lock = claimLock(store())
        if (!lock) return taken
        const actor =
          claims.get(name) ??
          createActor(
            machines.claim.provide({
              actors: {
                lock: machines.claiming(lock, name),
              },
            }),
            { clock: Clock.unref },
          ).start()
        // The oldest claim goes first, so a long-running backend holds a bounded map. Its actor
        // still ends its lock.
        if (!claims.has(name) && claims.size >= registeredLimit)
          claims.delete(claims.keys().next().value!)
        claims.set(name, actor)
        // The lock of the instance's last transaction ends just after its send, so the next
        // transaction waits for that end, and keeps the protocol nonce.
        const wait = signal ? { signal } : {}
        try {
          await waitFor(
            actor,
            (snapshot) => !snapshot.matches('releasing'),
            wait,
          )
          actor.send({ holder: taken.holder, type: 'claim.start' })
          await waitFor(
            actor,
            (snapshot) => !snapshot.matches('claiming'),
            wait,
          )
        } catch (error) {
          if (!signal?.aborted) throw error
        }
        if (signal?.aborted) {
          actor.send({ holder: taken.holder, type: 'fill.refused' })
          throw paymentAbort(signal)
        }
        return taken
      }

      /**
       * Returns `chain`, whose preparation of a transaction of an access key takes an expiring
       * nonce while another transaction of the same account is in flight in the instance, or with
       * `shared`, for each transaction that attaches no key authorization, and on a store with `lock`
       * also for a send that attaches it. A transaction that {@link outlasts} an expiring nonce takes
       * none. Both would otherwise fill
       * the same protocol nonce, and the node keeps one of them. Viem detects only transactions that
       * start in one turn of the event loop, and a server's requests start in turns of their own. A
       * client of a fixed session is `shared`, since another instance, such as that of another
       * request or replica, can send for the session at once. So is each client outside a page with
       * the plugin's `shared`. A send of `options.account`,
       * the client's own account, that no access key signs rejects with `options.refusal` before
       * the fill, so the node receives no request.
       */
      function coordinate(
        chain: Chain,
        options_coordinate: {
          account: LocalAccount
          /**
           * Returns the account that `account` reads now, for a client whose account follows the
           * session. Absent for a fixed account.
           */
          bind?: (() => LocalAccount | undefined) | undefined
          /** Returns the error that the signature of `account` would reject with. */
          refusal: () => Error
          shared: boolean
          /** Ends a preparation before the signature, so the transaction does not send. */
          signal: AbortSignal | undefined
        },
      ): Chain {
        const {
          account: account_client,
          bind,
          refusal,
          shared,
          signal,
        } = options_coordinate
        const prepare = (chain as TempoChain).prepareTransactionRequest
        if (!Array.isArray(prepare)) return chain
        // Viem types the hook's request by the chain's formatters, which a plain chain does not hold.
        const [fn, options] = prepare as unknown as readonly [
          (request: Prepare.Request, args: Prepare.Args) => unknown,
          unknown,
        ]
        const hook = {
          prepareTransactionRequest: [
            async (request: Prepare.Request, args: Prepare.Args) => {
              // An abort ends the preparation at its next phase, such as after a failed fill, where
              // Viem would fill again, or read the nonce, the fees, and the gas.
              if (signal?.aborted) {
                abandon(request, { prepared: true })
                throw paymentAbort(signal)
              }
              // Viem refills without the authorization of a registered access key. A refusal of a
              // fill whose mark kept the authorization off, such as after a reset of a local chain,
              // drops the mark, so the fill runs again with the authorization, once.
              if (args.phase === 'afterFillTransactionError') {
                // The transport refused the fill of an expired access key before the request, or the
                // node refused an access key that it holds revoked, which never registers again.
                // Viem would read the nonce and the fees, then refuse its estimate, so the refusal
                // ends the preparation.
                if (
                  refused(args.error, { refusals }) ||
                  refusedWith(args.error, { name: 'KeyAlreadyRevoked' })
                ) {
                  abandon(request)
                  throw args.error
                }
                const refilled = (await fn(request, args)) as
                  | Prepare.Request
                  | undefined
                if (!refilled) {
                  const reattached = await reattach(request, args)
                  // Viem ends the preparation at a reverted fill, such as one of a transfer above the
                  // spending limit. After any other refusal, it reads the fields itself, and sends.
                  if (!reattached && reverted(args.error)) abandon(request)
                  return reattached
                }
                // The refused fill can have waited for the store's lock for most of the time that its
                // deadline allows, so a deadline that this hook chose starts again.
                return expiring_filled.delete(deadlineName(request))
                  ? {
                      ...refilled,
                      validBefore:
                        Math.floor(Date.now() / 1000) + expiringLifetime,
                    }
                  : refilled
              }
              if (args.phase === 'afterFillParameters') {
                // Viem checks the chain and applies the caller's overrides before the final hook.
                const prepared = ((await fn(request, args)) ??
                  request) as Prepare.Request
                const { account } = prepared
                const error = await retry.limit(prepared, {
                  // A failed read refuses nothing, and the transaction sends.
                  payer: (tokens) =>
                    payer({
                      account: account?.address as `0x${string}`,
                      client: args.client,
                      tokens,
                    }).catch(() => undefined),
                })
                if (error) {
                  abandon(request)
                  throw error
                }
                // The signature follows, so an abort during the reads above signs nothing.
                if (signal?.aborted) {
                  abandon(request, { prepared: true })
                  throw paymentAbort(signal)
                }
                // The fill holds the nonce of the transaction that took the claim, which its
                // signature names.
                const claim = request[claimOf]
                if (
                  claim &&
                  !claim.prepared &&
                  prepared.nonceKey !== undefined &&
                  prepared.nonceKey !== 0n
                ) {
                  // Viem gave the transaction another nonce key, such as at two transfers at once. It
                  // needs no claim, and its send ends its entry as that of one without a claim.
                  claim.entry.claimed = false
                  claims
                    .get(claim.name)
                    ?.send({ holder: claim.holder, type: 'fill.refused' })
                } else if (
                  claim &&
                  !claim.prepared &&
                  prepared.nonce !== undefined
                ) {
                  if (claimants.size >= registeredLimit)
                    claimants.delete(claimants.keys().next().value!)
                  claimants.set(claim.holder, {
                    claim,
                    nonce: String(prepared.nonce),
                  })
                }
                return prepared
              }
              const { nonce, nonceKey, parameters } = request
              // The client's own account signs a transaction only with an access key on the chain.
              // Without one, the signature of a send would reject after the fill, so the fill would
              // only read the node, and its refusal, such as for a low balance, would hide the cause.
              // Viem's sends alone prepare `sidecars`, so a prepare or an estimate, which signs
              // nothing, still fills.
              // A prepared request that an app sends again holds the account that its preparation
              // bound, which stands for the client's own account.
              const own =
                request.account === account_client ||
                (!!bind &&
                  (isBound(request.account) || isPinned(request.account)))
              if (
                args.phase === 'beforeFillTransaction' &&
                own &&
                parameters?.includes('sidecars') &&
                account_client.source !== 'accessKey' &&
                !isPinned(request.account)
              )
                throw refusal()
              if (
                args.phase === 'beforeFillTransaction' &&
                isPinned(request.account)
              ) {
                const latest = bind?.()
                if (
                  !latest ||
                  !follows_pinned(request.account as LocalAccount, latest)
                )
                  throw new AccountChangedError()
              }
              // The client's own account follows the session, and Viem reads it again after the fill.
              // So the preparation takes the account that the session holds now, and that account
              // signs the transaction. Viem reads the request's account after this phase.
              const bound =
                args.phase === 'beforeFillTransaction' &&
                own &&
                !isPinned(request.account)
                  ? bind?.()
                  : undefined
              // The account that an earlier preparation bound still signs only for its own user and
              // account.
              if (
                bound &&
                request.account !== account_client &&
                !follows_bound(request.account as LocalAccount, bound)
              )
                throw new AccountChangedError()
              // A prepared request that an app changes and prepares again, with its nonce, is another
              // transaction. Its refusal leaves the claim to the first one, and its signature still
              // takes the claim.
              const claimed = request[claimOf]
              const marked =
                args.phase === 'beforeFillTransaction' && claimed
                  ? { ...request, [claimOf]: { ...claimed, prepared: true } }
                  : request
              const prepared = bound ? { ...marked, account: bound } : marked
              const { account } = prepared
              // Only a transaction whose nonce the node fills takes the protocol nonce. Viem's
              // estimate prepares no nonce, and sends nothing.
              if (
                args.phase !== 'beforeFillTransaction' ||
                account?.source !== 'accessKey' ||
                typeof account.address !== 'string' ||
                nonce !== undefined ||
                // Viem and the node fill an explicit nonce key of 0 with the protocol nonce too.
                (nonceKey !== undefined && nonceKey !== 0n) ||
                !parameters?.includes('nonce')
              )
                return fn(prepared, args)
              const sender = account.address.toLowerCase()
              const chainId = prepared.chainId ?? prepared.chain?.id
              const { concurrent, entry } = startSend(sender)
              const expiring = await (async () => {
                // An explicit nonce key of 0 asks for the protocol nonce, which a caller can need.
                if (nonceKey === 0n) return false
                // An expiring nonce would end the transaction before its caller expects it to land.
                if (outlasts(prepared)) return false
                if (concurrent) return true
                if (!shared) return false
                // On a store with `lock`, one instance at a time carries the key authorization, as
                // `hold` describes. The others wait, then fill again without it at the same time.
                // Viem keeps the nonce of the first fill there, so each takes its own before it.
                // A prepare that sends nothing yet keeps the protocol nonce, which has no deadline.
                if (store()?.lock && parameters.includes('sidecars'))
                  return true
                // Without `lock`, a transaction that carries the key authorization keeps the
                // protocol nonce. A concurrent one of another instance that carries it too then
                // fails at its send, since the node never includes a second registration of the
                // access key.
                return !(await carries(prepared))
              })()
              if (!expiring) {
                // Viem gives a transaction with a fee payer an expiring nonce of its own.
                if (shared || prepared.feePayer) return fn(prepared, args)
                const name = claimName(sender, chainId ?? chain.id)
                // The wait for another instance's claim can outlast the send limit. So the
                // transaction counts as in flight for the whole wait, and another transaction of the
                // instance takes an expiring nonce in place of the same claim. Its send limit starts
                // once it holds the claim.
                entry.claimed = true
                entry.expiresAt = Date.now() + claimLimit + sendLimit
                const taken = await claim(name, signal).catch(
                  (error: unknown) => {
                    dropSend(sender, entry)
                    throw error
                  },
                )
                entry.expiresAt = Date.now() + sendLimit
                return fn(
                  {
                    ...prepared,
                    [claimOf]: { ...taken, entry },
                  },
                  args,
                )
              }
              const filled = (await fn(
                { ...prepared, nonceKey: 'expiring' },
                args,
              )) as Prepare.Request
              if (prepared.validBefore === undefined) {
                // A fill that succeeds leaves its entry, so the oldest goes first.
                if (expiring_filled.size >= registeredLimit)
                  expiring_filled.delete(expiring_filled.values().next().value!)
                expiring_filled.add(deadlineName(filled))
              }
              return filled
            },
            options,
          ],
        }
        // The `extend` of a chain merges onto the chain that it came from, so a spread alone would keep
        // the old `extend`, and the `feeToken` of Viem's `createClient` would drop the hook and the
        // chain's own fields, such as `rpcUrls`.
        return defineChain({ ...chain, ...hook } as Chain)
      }

      /** Returns whether `request` attaches the key authorization of its access key. */
      async function carries(request: Prepare.Request) {
        const { account, keyAuthorization } = request
        // A request can name its own key authorization.
        if (keyAuthorization) return true
        const chainId = request.chainId ?? request.chain?.id
        if (!account?.keyAuthorizationManager || chainId === undefined)
          return false
        const pending = await account.keyAuthorizationManager.get({
          accessKey: account.accessKeyAddress as `0x${string}`,
          address: account.address as `0x${string}`,
          chainId,
        })
        return Boolean(pending)
      }

      /**
       * Returns `request` with the key authorization of its access key, for a fill that the node
       * refused because the chain does not hold the access key, while the request carries no
       * authorization. The watch of the transport dropped the mark of such a fill, so the manager
       * returns the authorization again. Returns `undefined` for any other refusal.
       */
      async function reattach(request: Prepare.Request, args: Prepare.Args) {
        const { account, keyAuthorization } = request
        const chainId = request.chainId ?? request.chain?.id
        if (
          keyAuthorization ||
          account?.source !== 'accessKey' ||
          !account.keyAuthorizationManager ||
          chainId === undefined ||
          !refusedWith(args.error, { name: 'KeyNotFound' })
        )
          return undefined
        const pending = await account.keyAuthorizationManager.get({
          accessKey: account.accessKeyAddress as `0x${string}`,
          address: account.address as `0x${string}`,
          chainId,
        })
        return pending ? { ...request, keyAuthorization: pending } : undefined
      }

      /**
       * Adds `name` to the instance's registrations. Without `limits`, an entry keeps the limits that
       * an earlier change set.
       */
      function remember(name: string, limits?: Registration['limits']) {
        const held = limits ?? registrations.get(name)
        // The oldest entry goes first, so a long-running backend holds a bounded map. An entry that
        // the map holds already only changes, so no other entry goes.
        if (!registrations.has(name) && registrations.size >= registeredLimit)
          registrations.delete(registrations.keys().next().value!)
        registrations.set(name, held)
      }

      /** Adds `name` to the registrations that a waiting fill trusts without the node. */
      function trust(name: string) {
        if (registeredHere.size >= registeredLimit)
          registeredHere.delete(registeredHere.values().next().value!)
        registeredHere.add(name)
      }

      /**
       * Records `registration` in the instance at once, and starts its write to the store. The
       * transaction waits for no write.
       */
      function mark(registration: Registration) {
        const { expiresAt, name } = registration
        // A change names only the limits that it sets, so the limits of an earlier change stay.
        const limits = joinLimits([
          registration.limits,
          registrations.get(name),
        ])
        // The chain holds the access key, so no later fill carries its authorization.
        filling.get(name)?.send({ type: 'registered' })
        filling.delete(name)
        // The payments that wait for the turn of a payment that keeps it wake too.
        carrying.get(name)?.end()
        carrying.delete(name)
        if (expiresAt && expiresAt <= Date.now()) return
        // A transaction in flight when its access key left the session lands later, and would write
        // the mark that `follow` deleted back for good.
        if (departed.has(name)) return
        // A live instance on the store reads the mark only at its start, so it hears it here. One
        // that heard the registration from another instance posts it again only with new limits.
        // The transaction landed already, so a post that throws, such as a custom store's, never
        // rejects it.
        // A message holds only the limits of this change, so it replaces no newer limit of another
        // token that the receiver holds.
        if (!registrations.has(name) || registration.limits)
          try {
            listen(name)?.({
              expiresAt,
              ...(registration.limits ? { limits: registration.limits } : {}),
            })
          } catch {}
        remember(name, limits)
        trust(name)
        // The write only saves a request of a later instance, and a remote store such as Redis
        // takes a round trip, so nothing awaits it, and a failed write changes nothing else.
        write(name, async () => {
          const held = store()
          // Another tab can have saved limits that this instance never read, since the default store
          // of a page sends no messages. Only a page changes limits, so no other write reads first.
          // A failed read rejects, so the write keeps the record whose limits it could not read, and
          // the instance keeps its mark for a later write.
          const saved =
            page || registration.limits
              ? await (async () => held?.getItem(name))()
              : undefined
          const joined = joinLimits([
            registration.limits,
            (saved as Partial<Registration> | undefined)?.limits,
            limits,
          ])
          // A mark that `forget` dropped since stays dropped.
          if (joined && registrations.has(name))
            remember(name, joinLimits([registrations.get(name), joined]))
          await held?.setItem(
            name,
            { expiresAt, ...(joined ? { limits: joined } : {}) },
            expiresAt ? { expiresAt } : {},
          )
        })
      }

      /**
       * Hears the registration `name` from the other instances on the store, and returns the function
       * that posts it to them, or `undefined` on a store without `connect`. A message counts as a mark
       * that the store held, so the node still decides a fill that carries the authorization already.
       */
      function listen(name: string) {
        // Without finalizers the store cannot reclaim a topic after its last listener leaves.
        // Keep the stored mark, but skip the optional announcement.
        if (typeof FinalizationRegistry !== 'function') return undefined
        const current = posts.get(name)
        if (current) return current
        const post = store()?.connect?.(name, (message) => {
          // The store delivers any value that a peer posts, and a throw here would reach no caller.
          const { expiresAt, limits } = (message ?? {}) as {
            expiresAt?: unknown
            limits?: unknown
          }
          if (typeof expiresAt !== 'number') return
          // An access key that left the session since keeps no mark.
          if (departed.has(name)) return
          if (expiresAt && expiresAt <= Date.now()) return
          remember(name, joinLimits([limits, registrations.get(name)]))
        })
        if (!post) return undefined
        // The oldest entry goes first, so a long-running backend holds a bounded map.
        if (posts.size >= registeredLimit)
          posts.delete(posts.keys().next().value!)
        posts.set(name, post)
        return post
      }

      // The last store write of each mark in progress, which the next write of the same mark follows,
      // so a deletion never lands before a write that started earlier.
      const writes = new Map<string, Promise<void>>()

      /**
       * Runs `fn`, a store write of the mark `name`, after the earlier writes of the mark, and
       * keeps it running after a Worker's response through `config.keySet.defer` when set.
       */
      function write(name: string, fn: () => Promise<void>) {
        const run = (writes.get(name) ?? Promise.resolve())
          .then(fn)
          .catch(() => undefined)
          .finally(() => {
            if (writes.get(name) === run) writes.delete(name)
          })
        writes.set(name, run)
        // A caller's `defer` can throw synchronously, such as outside a request scope; the mark
        // write still runs without turning a completed transaction or sign-out into an error.
        try {
          config.keySet?.defer?.(run)
        } catch {}
      }

      /**
       * Drops the mark `name`, in the instance and in its store, so the next transaction attaches the
       * authorization again.
       */
      function forget(name: string) {
        absent.delete(name)
        registrations.delete(name)
        registeredHere.delete(name)
        // The next fill attaches the authorization whether the deletion lands or not.
        write(name, async () => store()?.removeItem(name))
      }

      /**
       * Reads the store's marks of the access keys of `session`, on every chain, into `registrations`,
       * when the client is created. A fill that would attach the key authorization waits for this
       * read, up to {@link markReadLimit} after it starts.
       */
      function hydrate(session: Pick<Session.Any, 'accessKey' | 'accessKeys'>) {
        for (const accessKey of [
          session.accessKey,
          ...(session.accessKeys ?? []),
        ])
          if (accessKey) hydrateAccessKey(accessKey)
      }

      /** Reads the store's mark of `accessKey` into `registrations`. */
      function hydrateAccessKey(
        accessKey: NonNullable<Session.Any['accessKey']>,
      ) {
        const name = markName(accessKey)
        // The instance listens before it reads, so it misses no registration between the two. A
        // store whose `connect` throws still holds the mark.
        try {
          listen(name)
        } catch {}
        readMark(name)
      }

      /** Reads the store's mark `name` into `registrations`, unless a read of it is in progress. */
      function readMark(name: string) {
        const held = store()
        if (!held) return
        if (registrations.has(name) || reads_mark.has(name)) return
        // A failed read changes nothing. A fill of the access key waits for the read in progress, since
        // a fill that attaches a registered access key's authorization is refused and sent again.
        absent.delete(name)
        const started = performance.now()
        const read = (async () => held.getItem(name))()
          .then(
            (held) => {
              if (!held) {
                if (absent.size >= registeredLimit)
                  absent.delete(absent.keys().next().value!)
                absent.set(name, performance.now() - started)
                return
              }
              // The default IndexedDB store keeps entries past their `expiresAt`, so a read prunes them.
              const { expiresAt, limits } = held as Partial<Registration>
              if (expiresAt && expiresAt <= Date.now()) return forget(name)
              // A change during the read set newer limits than the store held.
              remember(name, joinLimits([registrations.get(name), limits]))
            },
            () => undefined,
          )
          .finally(() => {
            if (reads_mark.get(name) === waiting) reads_mark.delete(name)
          })
        // One deadline for each read, so every fill after it waits for no stalled store.
        const waiting = wait(read)
        reads_mark.set(name, waiting)
      }

      /**
       * Waits until no other payment carries the authorization of the access key of `key`. Returns
       * `undefined` once the chain holds the access key, else the function that ends this payment's
       * turn. A payment ends its turn after it starts the confirmation of its landed transaction, so
       * the next payment waits for that read, and finds the registration. A turn expires
       * {@link turnLimit} after it starts, and one waiting payment then takes the turn, so a payment
       * that stalls lets one other payment attach the authorization at a time. An abort of
       * `options.signal` rejects the wait with its reason.
       */
      async function turn(
        key: KeyAuthorizationManager.Key,
        options: viem.Registrations.turn.Options = {},
      ) {
        const { keyAuthorizationManager, signal } = options
        const name = registrationName(key)
        while (true) {
          await reads_mark.get(name)
          if (registrations.has(name)) return undefined
          // A payment whose account holds no pending key authorization attaches none, such as after
          // a refused fill drops the mark of a registered access key, so it takes no turn.
          if (
            keyAuthorizationManager &&
            !(await keyAuthorizationManager.get(key))
          )
            return undefined
          const earlier = carrying.get(name)
          // The earlier payment can stall, such as at an endpoint that never answers. So its turn
          // expires, and the first payment that wakes after the expiry takes the turn. The others
          // wake at the same time, find the new turn, and wait for it.
          if (!earlier) break
          const left = earlier.expiresAt - Date.now()
          if (left <= 0) break
          if (signal?.aborted) throw Signal.aborted(signal)
          await new Promise<void>((resolve, reject) => {
            const done = () => {
              clearTimeout(timer)
              signal?.removeEventListener('abort', abort)
              resolve()
            }
            const abort = () => {
              clearTimeout(timer)
              reject(Signal.aborted(signal!))
            }
            const timer = setTimeout(done, left)
            signal?.addEventListener('abort', abort, { once: true })
            void earlier.ended.then(done)
          })
        }
        if (signal?.aborted) throw Signal.aborted(signal)
        let end = () => {}
        const current: Turn = {
          end: () => end(),
          ended: new Promise<void>((resolve) => {
            end = resolve
          }),
          expiresAt: Date.now() + turnLimit,
        }
        carrying.set(name, current)
        const evict = () => {
          if (carrying.get(name) === current) carrying.delete(name)
        }
        // A payment that never ends its turn, such as a failed charge that sent its credential,
        // leaves the registry at the expiry, so a backend that pays for many access keys keeps none.
        const timer = setTimeout(evict, turnLimit)
        ;(timer as { unref?: () => void }).unref?.()
        return () => {
          // A failed send of the payment can still land, so its turn lasts until it expires.
          if (current.kept) return
          clearTimeout(timer)
          evict()
          end()
        }
      }

      // The marks of the access keys of the session that the instance showed last.
      let followed: readonly string[] = []
      // The marks of the access keys that left the session, which no later `mark` writes again.
      const departed = new Set<string>()

      /**
       * Starts the reads of the marks of the session's access keys, and drops the marks of the access
       * keys that left the session since, such as at a sign-out or at a sign-in with a new access key.
       * The instance never reads those marks again, and a store that keeps entries past their
       * `expiresAt`, such as IndexedDB or the secure store of `expo`, would keep them for good. A
       * status without a session to show yet, `pending`, drops none.
       */
      function follow(status: Session.Status<Session.Any>) {
        if (status.status === 'pending') return
        const { session } = status
        const names = [
          session?.accessKey,
          ...(session?.accessKeys ?? []),
        ].flatMap((accessKey) => (accessKey ? [markName(accessKey)] : []))
        for (const name of followed) {
          if (names.includes(name)) continue
          forget(name)
          posts.delete(name)
          if (departed.size >= registeredLimit)
            departed.delete(departed.values().next().value!)
          departed.add(name)
        }
        for (const name of names) departed.delete(name)
        followed = names
        // A saved session whose access key expired before the instance started never shows, since a
        // read of the store empties it. Its expired access keys never sign again, so their marks go.
        const renewing = context.session.renewing()
        for (const accessKey of [
          renewing?.accessKey,
          ...(renewing?.accessKeys ?? []),
        ]) {
          if (!accessKey || !AccessKey_internal.expired(accessKey)) continue
          const name = markName(accessKey)
          if (names.includes(name) || departed.has(name)) continue
          forget(name)
          posts.delete(name)
          if (departed.size >= registeredLimit)
            departed.delete(departed.values().next().value!)
          departed.add(name)
        }
        if (session) hydrate(session)
      }
      // The instance's own status, also where only another plugin, such as `mpp`, builds the
      // actions, so each instance that writes marks deletes them.
      follow(context.session.status.get())
      context.session.status.subscribe(follow)

      /**
       * Records the receipt `receipt` of the transaction `hash`, if an asynchronous send of it carried
       * an authorization. Changes nothing without a receipt.
       */
      function land(hash: string, receipt: unknown) {
        const registration = receipt
          ? landing.get(hash.toLowerCase())
          : undefined
        if (!registration) return
        landing.delete(hash.toLowerCase())
        if (included(receipt)) mark(registration)
        else fail(registration)
      }

      /**
       * Reads the receipts of the asynchronous sends that carry the registration `name` every
       * `options.interval` milliseconds, while the hold lasts and a fill waits for it. The app can read
       * that receipt with another client, such as wagmi's own, so only this read shows the instance
       * that the transaction landed. The fills that wait for one registration share the reads. A
       * failed read changes nothing, and a read that does not settle holds back no read of another hash.
       */
      async function confirm(
        name: string,
        options: {
          interval: number
          read: (hash: string) => Promise<unknown>
        },
      ) {
        const { interval, read } = options
        const actor = filling.get(name)
        if (!actor || confirming.has(name)) return
        confirming.add(name)
        try {
          while (
            !machines.free(actor.getSnapshot()) &&
            (waiters.get(name) ?? 0) > 0
          ) {
            // Send responses arrive in any order, so the latest one can be of an expired hold. Each
            // hash is a transaction of its own, so the reads of all of them repeat no call. A read
            // still in flight, such as one that never settles, holds back only its own hash.
            for (const [hash, registration] of landing) {
              if (registration.name !== name || reading.has(hash)) continue
              reading.add(hash)
              // The loop awaits no read. A transport can throw synchronously, which must not end
              // the reads.
              void Promise.resolve()
                .then(() => read(hash))
                .then(
                  (receipt) => land(hash, receipt),
                  () => undefined,
                )
                .finally(() => reading.delete(hash))
            }
            await waitFor(actor, machines.free, { timeout: interval }).catch(
              () => undefined,
            )
          }
        } finally {
          confirming.delete(name)
        }
      }

      /**
       * Waits until no other transaction carries the authorization of the registration `name`, and
       * holds it for the fill that starts. Returns the hold's count, and the function that reports
       * the fill's result to its own hold, or `undefined` once a transaction of this instance
       * registered the access key, or one of another instance did during the wait. The hold lasts
       * while its transaction can still register the access key, as `machines.hold` describes, and at
       * most {@link turnLimit}.
       */
      async function hold(
        name: string,
        options: {
          /** Starts the reads of {@link confirm} for the transaction that holds the registration. */
          confirm: () => void
          /**
           * Whether the fill names an expiring nonce, so it can start beside the next fill. A fill of
           * the protocol nonce, or of another nonce key, takes the next nonce of a sequence that the
           * instances share. It leaves the mark to the node, whose refusal spaces the fills.
           */
          independent: boolean
          /** The payment of the fill, whose next charge takes over the hold. */
          payment?: object | undefined
          signal: AbortSignal | undefined
        },
      ) {
        const { independent, payment, signal } = options
        if (signal?.aborted) throw paymentAbort(signal)
        // Two instances on one store, such as two runs of a CLI on `Store.file`, replicas on
        // `Store.redis`, or the instances of a server's requests on one `Store.memory`, hold no
        // actor in common. The node accepts both fills that carry the authorization before either
        // lands, and drops the second transaction, whose send then waits until it times out. So the
        // hold of an instance on a store with `lock` also takes the store's lock of the
        // registration, which ends with the hold. The lock of a `local` store runs in memory, so it
        // adds no round trip. The default store of a page has no `lock`, so the hold of a tab takes
        // a Web Lock, which its other tabs wait for.
        const shared = store()
        const locks = shared?.lock ? shared : webLocks()
        const actor =
          filling.get(name) ??
          createActor(
            locks
              ? machines.hold.provide({
                  actors: { lock: machines.locked(locks, `${name}:hold`) },
                })
              : machines.hold,
            { clock: Clock.unref, input: { shared: !!locks } },
          ).start()
        // The oldest hold goes first, so a long-running backend holds a bounded set.
        if (!filling.has(name) && filling.size >= registeredLimit)
          filling.delete(filling.keys().next().value!)
        filling.set(name, actor)
        // Waiting fills of this instance wait for its hold in memory, also while the hold waits for
        // the store's lock, so one fill at a time takes the store's lock. The hold's own timer keeps
        // no process alive, so the timeout of the wait does, and the hold expires before it ends.
        const wait = { ...(signal && { signal }), timeout: turnLimit }
        // The hold that this fill takes over from an earlier charge of its payment.
        let taken: number | undefined
        while (!machines.free(actor.getSnapshot())) {
          const { context } = actor.getSnapshot()
          // The endpoint answered the payment's earlier charge with another challenge, so that charge
          // rarely lands. It holds this one for {@link signLimit}, in which it can still land. Then
          // this charge takes over the hold, so the store's lock lasts until this one lands.
          if (payment && paymentHolds.get(payment) === context) {
            const ended = await waitFor(
              actor,
              (snapshot) =>
                machines.free(snapshot) || snapshot.context !== context,
              { ...wait, timeout: signLimit },
            ).then(
              () => true,
              () => false,
            )
            if (signal?.aborted) throw paymentAbort(signal)
            if (ended || !actor.getSnapshot().matches('sending')) continue
            taken = context.holds
            break
          }
          waiters.set(name, (waiters.get(name) ?? 0) + 1)
          options.confirm()
          await waitFor(actor, machines.free, wait)
            .catch(() => {
              if (signal?.aborted) throw paymentAbort(signal)
            })
            .finally(() => {
              const count = (waiters.get(name) ?? 1) - 1
              if (count > 0) waiters.set(name, count)
              else waiters.delete(name)
            })
        }
        if (signal?.aborted) throw paymentAbort(signal)
        // The transaction that held the registration registered the access key, so the fill
        // carries no authorization, and takes no hold.
        if (registeredHere.has(name)) return undefined
        const waiting = performance.now()
        actor.send(
          taken === undefined
            ? { type: 'fill.start' }
            : { hold: taken, type: 'fill.supersede' },
        )
        // `take` assigns a fresh context for each hold, including after a lock expires.
        if (payment) paymentHolds.set(payment, actor.getSnapshot().context)
        // Each result names its own hold, so a fill that outlives an expired hold ends no later one.
        const { holds } = actor.getSnapshot().context
        const settle = (type: 'fill.done' | 'fill.refused') => {
          // The endpoint can still broadcast the earlier charge, so its hold lasts until it expires,
          // also when the fill that took it over fails or its request aborts.
          if (type === 'fill.refused' && taken !== undefined) return
          actor.send({ hold: holds, type })
        }
        // Only an unsigned payment gives up its hold on abort. Once signed, its transaction can land.
        if (signal)
          void waitFor(
            actor,
            (snapshot) =>
              machines.free(snapshot) ||
              snapshot.matches('sending') ||
              snapshot.context.holds !== holds,
            { signal },
          ).catch(() => {
            if (signal.aborted) settle('fill.refused')
          })
        // The hold waits for the store's lock until it holds it. The lock of a `local` store waits in
        // memory, and the hold's own timer keeps no process alive, so the timeout of the wait does.
        // The store ends the lock of a stopped process, and its wait times out.
        const ready = (snapshot: machines.hold.Snapshot) =>
          !snapshot.matches('locking') || snapshot.context.holds !== holds
        while (!ready(actor.getSnapshot()))
          await waitFor(actor, ready, wait).catch(() => {
            if (signal?.aborted) throw paymentAbort(signal)
          })
        if (signal?.aborted) throw paymentAbort(signal)
        // A long wait means that another instance held the lock, whose transaction can have
        // registered the access key since this instance read no mark. The mark then saves the fill
        // that the node would refuse. A free lock takes about as long as that read, so a slow store
        // alone starts no second read.
        const missed = independent && locks ? absent.get(name) : undefined
        if (
          missed !== undefined &&
          performance.now() - waiting >= contendedWait + missed * 2
        ) {
          readMark(name)
          await reads_mark.get(name)
          if (signal?.aborted) throw paymentAbort(signal)
          if (registrations.has(name)) {
            trust(name)
            actor.send({ hold: holds, type: 'fill.refused' })
            return undefined
          }
          // The read spent some of the hold's time, and the fill needs all of it.
          actor.send({ hold: holds, type: 'fill.sent' })
        }
        return { hold: holds, settle }
      }

      /**
       * Hands the hold `hold` of the registration `name` to the signature of the transaction `key`.
       * A registration has one hold at a time, so the entries of its earlier fills go, and no
       * signature takes a superseded hold. A fill whose hold expired hands off nothing.
       */
      function handOff(name: string, key: string, hold: number) {
        // A fill that outlived its hold hands off nothing, so it removes no later fill's entry.
        if (filling.get(name)?.getSnapshot().context.holds !== hold) return
        filled.delete(name)
        if (filled.size >= registeredLimit)
          filled.delete(filled.keys().next().value!)
        filled.set(name, { hold, key })
      }

      /**
       * Ends the hold of the transaction of `registration` once it can no longer register the
       * access key. A transaction that outlived its hold ends no later one.
       */
      function fail(registration: Registration) {
        const { hold, name } = registration
        if (hold !== undefined)
          filling.get(name)?.send({ hold, type: 'transaction.failed' })
      }

      /**
       * Returns `account`, whose key authorization stays unattached once the chain registered its
       * access key: after a transaction that attached it landed, or after Viem found it registered,
       * in this instance or in an earlier one on the same store.
       */
      function track(account: LocalAccount | undefined) {
        const manager = (account as Account.AccessKeyAccount | undefined)
          ?.keyAuthorizationManager
        if (!account || !manager) return account
        const tracked: KeyAuthorizationManager.KeyAuthorizationManager = {
          async get(key) {
            const pending =
              (await manager.get(key)) ??
              (recovering.has(registrationName(key))
                ? removed.get(registrationName(key))
                : undefined)
            // The store's mark reaches `registrations` through `hydrate`, which starts its read when
            // the client is created, so a transaction of a followed session starts no store read.
            if (!pending) return undefined
            // A page reads its saved session at its start without a status, which stays `pending`
            // until the first `session.get` or status subscription, so `follow` read no mark of a
            // session that only a transaction reads, such as after a reload. Its first fill on a chain
            // reads the mark of each access key of that chain, once. An access key of another chain
            // stays unparsed until a fill on its own chain.
            const session = context.session.get()
            if (session && context.session.status.get().status === 'pending')
              for (const accessKey of [
                session.accessKey,
                ...(session.accessKeys ?? []),
              ]) {
                if (!accessKey) continue
                if (Number(accessKey.chainId) !== Number(key.chainId)) continue
                const name = markName(accessKey)
                if (restored.has(name)) continue
                if (restored.size >= registeredLimit)
                  restored.delete(restored.values().next().value!)
                restored.add(name)
                hydrateAccessKey(accessKey)
              }
            // An instance that already holds the registration waits for no store.
            if (!registrations.has(registrationName(key)))
              await reads_mark.get(registrationName(key))
            // Viem's recovery of a fill that the node refused reads the authorization again, so a
            // mark that lands after a fill carried it keeps it until Viem removes it.
            if (
              recovering.has(registrationName(key)) ||
              !registrations.has(registrationName(key))
            )
              return pending
            if (unattached.size >= registeredLimit)
              unattached.delete(unattached.values().next().value!)
            unattached.add(registrationName(key))
            return undefined
          },
          // Viem removes the authorization once the chain registered the access key, or once it
          // expired. `mark` skips the expired one.
          async remove(key) {
            const pending = await manager.get(key)
            await manager.remove(key)
            recovering.delete(registrationName(key))
            if (pending) {
              if (removed.size >= registeredLimit)
                removed.delete(removed.keys().next().value!)
              removed.set(registrationName(key), pending)
            }
            if (pending)
              mark({
                expiresAt: Number(pending.expiry ?? 0) * 1000,
                name: registrationName(key),
              })
          },
          set: (key, value) => manager.set(key, value),
        }
        return {
          ...account,
          keyAuthorizationManager: tracked,
          async signTransaction(transaction, options) {
            const signed = await account.signTransaction(transaction, options)
            const signer = (account as { accessKeyAddress?: string })
              .accessKeyAddress
            if (signer) {
              if (signers.size >= registeredLimit)
                signers.delete(signers.keys().next().value!)
              signers.set(signed, signer)
            }
            // A transaction that is signed but never sent stays, so the oldest goes first.
            if (senders_signed.size >= registeredLimit)
              senders_signed.delete(senders_signed.keys().next().value!)
            const address = account.address.toLowerCase()
            const { nonceKey } = transaction as { nonceKey?: unknown }
            const named =
              (nonceKey === undefined || nonceKey === 0n) &&
              transaction.chainId !== undefined
                ? claimName(address, transaction.chainId)
                : undefined
            // Only the transaction that took the claim holds it, and not another one of the protocol
            // nonce, such as one of an explicit nonce.
            const taken = (
              transaction as Pick<Prepare.Request, typeof claimOf>
            )[claimOf]
            const claimant = taken && claimants.get(taken.holder)
            const claim =
              claimant?.claim.name === named &&
              claimant?.nonce === String(transaction.nonce)
                ? claimant?.claim
                : undefined
            if (claim) claimants.delete(claim.holder)
            senders_signed.set(signed, { address, claim })
            if (claim)
              claims
                .get(claim.name)
                ?.send({ holder: claim.holder, type: 'transaction.signed' })
            const { keyAuthorization } = transaction as {
              keyAuthorization?: KeyAuthorization.KeyAuthorization | undefined
            }
            if (keyAuthorization) {
              const name = registrationName({
                accessKey: keyAuthorization.address,
                address: account.address,
                chainId: Number(keyAuthorization.chainId),
              })
              // The transaction takes the hold of its own fill, which its failure names.
              const key = nonceName(name, transaction as Nonced)
              const entry = filled.get(name)
              const hold =
                entry?.key === key || entry?.key === unfilledName(name)
                  ? entry?.hold
                  : undefined
              if (hold !== undefined) filled.delete(name)
              const actor = filling.get(name)
              // A transaction that is signed but never sent stays, so the oldest goes first.
              if (attaching.size >= registeredLimit)
                attaching.delete(attaching.keys().next().value!)
              attaching.set(signed, {
                accessKey: keyAuthorization.address,
                expiresAt: Number(keyAuthorization.expiry ?? 0) * 1000,
                hold,
                name,
              })
              if (hold !== undefined)
                actor?.send({ hold, type: 'transaction.signed' })
            } else {
              const name = registrationName({
                accessKey: (account as Account.AccessKeyAccount)
                  .accessKeyAddress,
                address: account.address,
                chainId: Number(transaction.chainId),
              })
              if (unattached.has(name)) {
                // A transaction that is signed but never sent stays, so the oldest goes first.
                if (omitting.size >= registeredLimit)
                  omitting.delete(omitting.keys().next().value!)
                omitting.set(signed, name)
              }
            }
            return signed
          },
        } as LocalAccount
      }

      /**
       * Returns `value`, the transport of the client of `chainId`, which refuses a transaction of an
       * expired access key that this app holds before the request. Outside a page, the refusal is the
       * error of `lapse`: `session.get` empties such a session, and no retry renews its access key
       * there. With `options.renews`, on a page whose retry renews the access key, the refusal is
       * {@link AccessKeyExpiredError}, which the retry reads as an access key that the chain does not
       * hold. A transaction of the access key fills or estimates with its `keyId` first, and
       * `expiring` refuses the signature of one whose fields are all given, so the node receives no
       * request that carries the access key. A refused fill ends the preparation, so Viem reads no
       * nonce or fees after it. Reads, the owner's signatures, and the
       * access key changes that Tempo ID sends make no such request.
       */
      function refuse(
        value: Transport,
        options: {
          chainId: number
          /** Whether a retry on the page renews the access key. Defaults to `false`. */
          renews?: boolean | undefined
          session?: Pick<Session.Any, 'accessKey' | 'accessKeys'> | undefined
        },
      ): Transport {
        const { chainId, renews = false, session: fixed } = options
        /** Returns the refusal of a transaction of the expired access key. */
        const refusal = () => {
          const error = (() => {
            if (fixed) return lapse_fixed(fixed)
            if (renews) return new AccessKeyExpiredError()
            const error = lapse(context.session.get())
            lapses.add(error)
            return error
          })()
          refusals.add(error)
          return error
        }
        return (parameters) => {
          const instance = value(parameters)
          return {
            ...instance,
            async request(args, options) {
              const request = (
                args.params as readonly unknown[] | undefined
              )?.[0] as { from?: string; keyId?: string } | undefined
              const session = fixed ?? context.session.get()
              const accessKey = accessKeyOn(session, { chainId })
              const keyId = accessKey?.keyAuthorization.keyId
              // The same signing material can hold an authorization for another account, which
              // stays valid, so only a transaction of the access key's own account is refused.
              if (
                prepares.has(args.method) &&
                accessKey &&
                keyId &&
                typeof request?.keyId === 'string' &&
                typeof request.from === 'string' &&
                Address.validate(request.keyId, { strict: false }) &&
                Address.validate(request.from, { strict: false }) &&
                Address.isEqual(request.keyId, keyId) &&
                Address.isEqual(request.from, accessKey.account) &&
                lapsed(session, { chainId })
              )
                // Viem prepares the transaction again after a refused fill, so a read of the session
                // here could adopt a newer session that then sends. The call's rejection starts it.
                throw refusal()
              return await instance.request(args, options)
            },
          } as ReturnType<Transport>
        }
      }

      /**
       * Returns `value`, the transport of the client of `chainId`, whose landed transactions that
       * attach a key authorization mark their access key as registered. Once `options.signal` aborts,
       * it sends no signed transaction.
       */
      function watch(
        value: Transport,
        options: viem.Registrations.watch.Options,
      ): Transport {
        const { chainId, signal } = options
        return (parameters) => {
          const instance = value(parameters)
          return {
            ...instance,
            async request(args, options) {
              const signed = (
                args.params as readonly unknown[] | undefined
              )?.[0]
              const registration =
                sends.has(args.method) && typeof signed === 'string'
                  ? attaching.get(signed)
                  : undefined
              if (registration) attaching.delete(signed as string)
              const sender =
                sends.has(args.method) && typeof signed === 'string'
                  ? senders_signed.get(signed)
                  : undefined
              if (sender) senders_signed.delete(signed as string)
              /** Ends the transaction's entry in `sending`, and its claim of the protocol nonce. */
              const end = () => {
                if (!sender) return
                if (sender.claim) dropSend(sender.address, sender.claim.entry)
                else endSend(sender.address)
                if (sender.claim)
                  claims
                    .get(sender.claim.name)
                    ?.send({ holder: sender.claim.holder, type: 'send.end' })
              }
              // An abort between the signature and the send still sends nothing, so the transaction
              // ends here. After the request starts, the node can take it, so its answer decides.
              if (sends.has(args.method) && signal?.aborted) {
                end()
                if (registration) fail(registration)
                throw paymentAbort(signal)
              }
              // The mark that kept the authorization off this fill, estimate, or send.
              const omitted = (() => {
                if (sends.has(args.method) && typeof signed === 'string') {
                  const name = omitting.get(signed)
                  omitting.delete(signed)
                  return name
                }
                if (!prepares.has(args.method)) return undefined
                const request = signed as
                  | {
                      from?: unknown
                      keyAuthorization?: unknown
                      keyId?: unknown
                    }
                  | undefined
                if (
                  !request ||
                  request.keyAuthorization ||
                  typeof request.from !== 'string' ||
                  typeof request.keyId !== 'string'
                )
                  return undefined
                const name = registrationName({
                  accessKey: request.keyId as `0x${string}`,
                  address: request.from as `0x${string}`,
                  chainId,
                })
                return unattached.has(name) ? name : undefined
              })()
              const carried = (() => {
                if (args.method !== 'eth_fillTransaction') return undefined
                const request = signed as
                  | { from?: unknown; keyAuthorization?: { keyId?: unknown } }
                  | undefined
                const accessKey = request?.keyAuthorization?.keyId
                if (
                  typeof request?.from !== 'string' ||
                  typeof accessKey !== 'string'
                )
                  return undefined
                return registrationName({
                  accessKey: accessKey as `0x${string}`,
                  address: request.from as `0x${string}`,
                  chainId,
                })
              })()
              const payment = carried
                ? payments.get(signed as object)
                : undefined
              // The fill waits for an earlier transaction that carries the same authorization. Once
              // that one lands, Viem fills it again without the authorization.
              const { nonceKey } = (signed ?? {}) as { nonceKey?: unknown }
              const holding = {
                // The fill waits for the hold, not for the reads, and `confirm` catches each failed
                // read, so its promise needs no await.
                confirm: () =>
                  void confirm(carried!, {
                    interval: parameters.pollingInterval ?? 500,
                    read: (hash) =>
                      instance.request({
                        method: 'eth_getTransactionReceipt',
                        params: [hash],
                      }),
                  }),
                independent:
                  !!carried &&
                  typeof nonceKey === 'string' &&
                  BigInt(nonceKey) === maxUint256,
                payment,
                signal,
              }
              let held = carried ? await hold(carried, holding) : undefined
              // `hold` returns no hold for a registration it saw marked, but the mark can go before
              // the fill resumes. The fill then waits for the hold again, so no fill sends the
              // authorization without a hold, and none refuses it once the mark went.
              while (carried && !held && !registeredHere.has(carried))
                held = await hold(carried, holding)
              // A transaction of this instance registered the access key while this fill waited for
              // its hold, so the node would refuse the authorization. The fill refuses it as the node
              // does, without the request, and Viem's recovery fills it again without it.
              if (carried && registeredHere.has(carried)) {
                // A hold taken before the registration ends, so it keeps no store lock.
                held?.settle('fill.refused')
                if (recovering.size >= registeredLimit)
                  recovering.delete(recovering.values().next().value!)
                recovering.add(carried)
                throw new RpcRequestError({
                  body: { method: args.method, params: args.params },
                  error: {
                    code: -32003,
                    message: 'Account keychain error: KeyAlreadyExists',
                  },
                  url: '',
                })
              }
              if (carried && signal?.aborted) throw paymentAbort(signal)
              const signer =
                sends.has(args.method) && typeof signed === 'string'
                  ? signers.get(signed)
                  : undefined
              const result = await instance
                .request(args, options)
                // The node holds a sent transaction once the send settles, so a later fill reads the
                // next nonce.
                .finally(end)
                .catch((error: unknown) => {
                  // Viem sends the transaction of a failed fill, unless the node reverted it, or
                  // refused its authorization as registered or revoked. Its signature then takes the
                  // hold.
                  if (
                    held &&
                    !signal?.aborted &&
                    !reverted(error) &&
                    !refusedWith(error, { name: 'KeyAlreadyExists' }) &&
                    !refusedWith(error, { name: 'KeyAlreadyRevoked' })
                  ) {
                    handOff(carried!, unfilledName(carried!), held.hold)
                    held.settle('fill.done')
                  }
                  // A refused fill sends no transaction.
                  else held?.settle('fill.refused')
                  // A refused send rarely lands, and a later fill that carries the authorization
                  // finds a registration that it made through Viem's recovery.
                  if (registration) fail(registration)
                  // A send that carried the authorization and failed can still land, such as one
                  // whose receipt the node did not return in time. So the payment that carries it
                  // keeps its turn until the turn expires, and the next payment then finds the
                  // registration on the chain.
                  if (registration) {
                    const held = carrying.get(registration.name)
                    if (held) held.kept = true
                  }
                  // Only a refusal for an access key that the chain does not hold shows that the mark
                  // is stale, so a later transaction attaches the authorization again. Any other
                  // failure, such as a refusal of the relay route, a lost connection, a low balance, or
                  // a spent limit, does not show this, so the mark stays. A relay route can refuse the
                  // fill before the node reads it, so the estimate and the send drop the mark too.
                  if (omitted && refusedWith(error, { name: 'KeyNotFound' }))
                    forget(omitted)
                  // A fill that carried the authorization of a registered access key, such as one
                  // that another transaction of the session registered meanwhile, is refused.
                  // Viem's recovery then reads the authorization, and removes it from the fill.
                  const refused = refusedWith(error, {
                    name: 'KeyAlreadyExists',
                  })
                  if (carried && refused) {
                    if (recovering.size >= registeredLimit)
                      recovering.delete(recovering.values().next().value!)
                    recovering.add(carried)
                  }
                  // The node took the transaction, and Viem waits for its receipt by this hash.
                  if (signer) {
                    const hash = pendingHash(error, signed as `0x${string}`)
                    if (hash) {
                      signers.delete(signed as string)
                      signers.set(hash.toLowerCase(), signer)
                    }
                  }
                  throw error
                })
              if (signer) {
                signers.delete(signed as string)
                const hash =
                  typeof result === 'string'
                    ? result
                    : (result as { transactionHash?: unknown } | null)
                        ?.transactionHash
                if (typeof hash === 'string')
                  signers.set(hash.toLowerCase(), signer)
              }
              if (held) {
                if (signal?.aborted) throw paymentAbort(signal)
                const key = machines.fillName(carried!, {
                  request: signed as Nonced,
                  transaction:
                    (result as { tx?: Nonced } | undefined)?.tx ?? {},
                })
                if (key !== undefined) {
                  handOff(carried!, key, held.hold)
                }
                held.settle('fill.done')
              }
              // A receipt shows that the chain applied the authorization, also a reverted one: the
              // chain registers the access key before it runs the calls, such as for a transfer whose
              // fee spends the rest of its limit. An asynchronous send's receipt arrives with a later
              // read.
              if (
                registration &&
                args.method === 'eth_sendRawTransactionSync'
              ) {
                if (included(result)) mark(registration)
                else fail(registration)
              } else if (registration && typeof result === 'string') {
                if (landing.size >= registeredLimit)
                  landing.delete(landing.keys().next().value!)
                landing.set(result.toLowerCase(), registration)
              }
              if (
                args.method === 'eth_getTransactionReceipt' &&
                typeof signed === 'string'
              )
                land(signed, result)
              return result
            },
          } as ReturnType<Transport>
        }
      }

      /** Returns the options of the chain of `chainId` that name its transport and relay route. */
      function routing(chainId: number) {
        if (typeof options === 'function') return options(chainId)
        // The object form names one chain: its `chain`, or the instance's configured chain, which a
        // switch never moves. Other chains keep their own RPC, so one transport or route never
        // serves another chain's requests.
        const target = options.chain?.id ?? context.chain.configured
        return chainId === target ? options : {}
      }

      /**
       * Returns the relay route of the chain of `chainId`, with its `credentials`, or `undefined`
       * without one. An object without a URL, such as one from an unset variable, names no route,
       * since Viem's `http()` would send its requests to the chain's own RPC.
       */
      function relayOf(chainId: number): viem.Relay | undefined {
        const { relay } = routing(chainId)
        const route = typeof relay === 'string' ? { url: relay } : relay
        if (!route?.url) return undefined
        return route
      }

      /** Returns the transport of the chain of `chainId` without its relay route. */
      function rpc(chainId: number): Transport {
        return routing(chainId).transport ?? http()
      }

      // The plugin's chains and transports, which the clients and the wagmi plugin share.
      const own = {
        chain: chainOf,
        chains,
        registrations: {
          change(key, options) {
            const name = registrationName(key)
            const session = context.session.get()
            const accessKey = [
              session?.accessKey,
              ...(session?.accessKeys ?? []),
            ].find((entry) => entry && markName(entry) === name)
            if (!accessKey) return
            mark({
              expiresAt: AccessKey_internal.expiry(accessKey) ?? 0,
              limits: options.limits?.map((entry) => ({
                limit: numberToHex(entry.limit),
                token: entry.token,
              })),
              name,
            })
          },
          hydrate,
          landed(
            signed: string,
            confirm: (accessKey: Address.Address) => Promise<boolean>,
          ) {
            const registration = attaching.get(signed)
            if (!registration) return
            attaching.delete(signed)
            const { accessKey, name } = registration
            // Another sender's report proves nothing, so the chain confirms the registration first.
            // Nothing awaits the read, and the access key's next fill waits for it, up to
            // §markReadLimit§, as for a store read. It also waits for an earlier read in progress,
            // which can find a registration that this one does not.
            const earlier = reads_mark.get(name)
            const read = confirm(accessKey)
              .then(
                (held) => (held ? mark(registration) : earlier),
                () => earlier,
              )
              .finally(() => {
                if (reads_mark.get(name) === waiting) reads_mark.delete(name)
              })
            const waiting = wait(read)
            reads_mark.set(name, waiting)
          },
          payments,
          track: (account: Account.AccessKeyAccount) =>
            track(account) as Account.AccessKeyAccount,
          turn,
          watch,
        },
        retry: {
          classify: retry.classify,
          errorName: retry.errorName,
          fix: (failure, options) =>
            fix_joined(failure, {
              ...options,
              feeToken: feeTokenOf(options.chainId),
              parameters: undefined,
              relayed: !!relayOf(options.chainId),
              // The check of a spent limit only reads the chain, so it needs no relay route.
              transport: rpc(options.chainId),
            }),
          kinds: (chainId, call) => kinds(resolve(chainId).retry ?? true, call),
          resends: (chainId) => {
            const value = resolve(chainId).retry ?? true
            return typeof value === 'boolean'
              ? value
              : value.accessKey !== false
          },
          transport: retry.transport,
        },
        rpc,
        transport: (
          chainId: number,
          options: { token?: boolean | undefined } = {},
        ) => {
          const { token = true } = options
          const relay = relayOf(chainId)
          const transport = rpc(chainId)
          // Viem's `withRelay` sends a fill, and a raw transaction without its fee payer's signature, to
          // the relay route, and every other request to `transport`.
          if (!relay) return transport
          const { credentials = 'same-origin', url: route } = relay
          return withRelay(
            transport,
            http(route, {
              fetchFn: (input, init) =>
                relayFetch(input, init, {
                  credentials: token ? credentials : 'omit',
                }),
            }),
          )
        },
      } satisfies viem.Settings

      /**
       * Sends a request to the relay route with the access token of the instance's session, which
       * `session.accessToken` returns, so the route can verify its caller. With `same-origin`, only
       * a route at one of the app's origins receives the token: the page's, or that of `redirectUri`
       * or `clientId`. With `include`, any route does, and with `omit`, none, as for a fixed
       * session's client. A request that already names an `Authorization` header, such as from a
       * relay URL's credentials, keeps it. Without a token, such as while signed out, after a failed
       * refresh, or for a token that another DPoP key binds, the request carries none. If the route
       * refuses the access token with an `invalid_token` challenge, such as where its clock reads the
       * token as expired, the tokens refresh once and the request goes again, as `session.fetch` sends it.
       * At another origin, the page reads the refusal from the JSON-RPC body of the relay route,
       * also where the route does not list `WWW-Authenticate` in `Access-Control-Expose-Headers`.
       */
      async function relayFetch(
        input: string | URL | Request,
        init: RequestInit | undefined,
        options: { credentials: viem.Relay['credentials'] },
      ) {
        const { credentials } = options
        const url = input instanceof Request ? input.url : input
        const send = () => (config.fetch ?? globalThis.fetch)(url, init)
        if (
          credentials === 'omit' ||
          (credentials !== 'include' && !appOrigins().includes(origin(url))) ||
          new Headers(init?.headers).has('authorization')
        )
          return send()

        const session = sessions.get(config)
        if (!session) return send()
        // `session.fetch` reads the access token once. A failure of that read, such as a sign-out or
        // a failed refresh, sends the request without a token. A failure of the request itself
        // rejects. Its error has no common class: Expo's `fetch` rejects offline with an `Error`,
        // and a browser's with a `TypeError`.
        let sent = false
        return session
          .fetch({
            init,
            onSend: () => {
              sent = true
            },
            url,
          })
          .catch((error: unknown) => {
            if (sent || error instanceof TypeError) throw error
            if (error instanceof Error && error.name === 'AbortError')
              throw error
            return send()
          })
      }

      /**
       * Returns the app's origins: the page's, and those of `redirectUri` and of a `clientId` that
       * is a URL.
       */
      function appOrigins() {
        return [
          // Only a page has an origin. The `location` getter throws in Deno without `--location`.
          typeof document !== 'undefined' ? location.origin : undefined,
          config.redirectUri && origin(config.redirectUri),
          origin(config.clientId),
        ].filter((value) => value && value !== 'null')
      }

      /**
       * Returns the origin of `url`, resolved against the page, or `undefined` for a URL that does
       * not resolve, such as a relative one outside a page.
       */
      function origin(url: string | URL) {
        try {
          const base =
            typeof document !== 'undefined' ? location.href : undefined
          return new URL(url, base).origin
        } catch {
          return undefined
        }
      }

      /**
       * Returns a live access token of `session`, as `session.accessToken` returns it: a token that
       * holds for over 5 seconds serves while its refresh runs beside it, so the read waits for no
       * refresh. On a page, a failed refresh or a token that another DPoP key binds returns
       * `undefined`, so the read sends the session cookie, as `account.get` does. Elsewhere it throws.
       * Returns `undefined` when the instance holds another user's session.
       */
      async function accessToken(session: Session.Any) {
        const read = sessions.get(config)?.accessToken
        const token = await (async () => {
          // An instance whose `viem` client ran without `extend` refreshes through the context
          // alone.
          if (!read) return refreshed(session)
          if (Api.page() === undefined) return read()
          return read().catch(() => undefined)
        })()
        if (!Session.same(context.session.get(), session)) return undefined
        return token
      }

      /**
       * Returns the user's passkey that approves a coordinated transaction of a configurable account
       * on `chainId`: the passkey owner of the session's Tempo Account that the account's
       * configuration names. The configuration is the account's, else the stored
       * operation's of `hash`, else the chain's. The session's account serves when it belongs to the
       * chain, else a read of Tempo ID returns it.
       *
       * @throws {OwnerRequiredError} When no passkey of the user owns the account.
       */
      async function owner(
        client: Client,
        options: {
          account: Account.ConfigurableAccount | undefined
          chainId: number
          hash: `0x${string}` | undefined
        },
      ) {
        const { account, chainId, hash } = options
        const session = context.session.get()
        if (!session) throw new SignedOutError()
        const owners = await (async () => {
          // The session's account belongs to the chain of its access key, or without one to the
          // instance's chain, as for the owner's signatures.
          const held = session.accessKey
            ? Number(session.accessKey.chainId) === chainId
            : chainId === config.chainId
          if (held && session.account) return session.account.owners
          const token = await accessToken(session)
          const AccountActions = await import('../actions/account.js')
          const read = await AccountActions.get(config, {
            ...(token ? { accessToken: token } : {}),
            chain: chainId,
            getFn: config.getFn,
          })
          return read?.owners ?? []
        })()
        if (owners.length === 0) throw new OwnerRequiredError()

        // Even one passkey reads the configuration, so a non-owner throws before any ceremony.
        const configuration = await (async () => {
          if (account?.config) return account.config
          if (hash) {
            // A pending operation reads as a transaction that holds it, on a Tempo chain.
            const transaction = (await getTransaction(client, { hash })) as {
              operation?: { config: Account.ConfigurableAccount['config'] }
            }
            return transaction.operation?.config
          }
          if (account)
            return await Actions.accounts.getConfig(client, {
              address: account.address,
            })
          return undefined
        })()
        const found = owners.find((entry) =>
          configuration?.owners.some((item) =>
            Address.isEqual(item.owner, entry.address),
          ),
        )
        if (!found) throw new OwnerRequiredError()
        return found
      }

      /**
       * Returns whether a transaction of the instance's session coordinates owner approvals without
       * an owner, so the user's passkey approves: an approval by `hash` alone, or a transaction or an
       * approval of a configurable account that holds no local owner.
       */
      function coordinated(parameters: Coordinated) {
        const { account, hash, owner } = parameters
        if (owner) return false
        const configurable =
          !!account &&
          typeof account === 'object' &&
          account.source === 'configurable'
        if (hash && account === undefined) return true
        // A configurable account with a local owner approves as Viem does, by `hash` or not.
        return (
          configurable &&
          (account as Account.ConfigurableAccount).owners.length === 0
        )
      }

      /**
       * Drops the material of the session's access key `accessKey` of `account` on chain `chainId`
       * once an owner revoked it there, and keeps the access key as data. Its entries of other
       * chains and accounts keep their material. The next transaction then rejects with
       * `Accounts.AccessKeyRequiredError` before the node receives it, and the store keeps no
       * private key that signs nothing.
       */
      async function drop(options: {
        accessKey: Address.Address
        account: Address.Address
        chainId: number
      }) {
        const { accessKey, account, chainId } = options
        const address = accessKey.toLowerCase()
        // One public access key can act on several chains and accounts, and a revocation covers only
        // its own.
        const strip = <entry extends Session.Any['accessKey']>(
          entry: entry,
        ) => {
          if (
            !entry ||
            Number(entry.chainId) !== chainId ||
            !Address.isEqual(entry.account, account) ||
            entry.keyAuthorization.keyId.toLowerCase() !== address
          )
            return entry
          const { keyPair: _keyPair, privateKey: _privateKey, ...data } = entry
          return data as entry
        }
        // A refresh can rotate the tokens meanwhile, so the write takes the latest saved session
        // under the lock that a refresh holds. The reload can adopt another user's session, and
        // then commits nothing, so the reload runs the plugins' `afterSignIn` hooks for it.
        await context.session.exclusive(async (hold) => {
          const session = await context.session.reload({ hooks: true })
          // A guest session holds no access key.
          if (!session || Session.guest(session)) return
          const accessKeys = session.accessKeys?.map(strip)
          const next = {
            ...session,
            accessKey: strip(session.accessKey),
            ...(accessKeys ? { accessKeys } : {}),
          }
          if (
            next.accessKey === session.accessKey &&
            accessKeys?.every(
              (entry, i) => entry === session.accessKeys![i],
            ) !== false
          )
            return
          await context.session
            .change({ hold, locked: true, update: true })
            .commit(next)
        })
      }

      /**
       * Returns a live access token of `session`, refreshed through the context when it expires
       * within 30 seconds.
       */
      async function refreshed(session: Session.Any) {
        if (!Session.tempoId(session)) return undefined
        if (session.expiresAt - 30_000 > Date.now()) return session.accessToken
        const Core = await import('../internal/Core.js')
        return (await Core.refresh(context, { margin: 30_000 }))?.accessToken
      }

      /**
       * Returns the account of the instance's session on `chainId`, or `undefined` while signed out.
       * `accounts` caches it for each session.
       */
      function accountOf(session: Session.Any, chainId: number) {
        let byChain = accounts.get(chainId)
        if (!byChain) accounts.set(chainId, (byChain = new WeakMap()))
        // A guest session's key pair signs as the root account, on every chain, with no access key.
        if (!byChain.has(session) && Session.guest(session))
          byChain.set(session, GuestKey.account(config, { session }))
        if (!byChain.has(session))
          byChain.set(
            session,
            track(
              expiring(
                Signer.fromSession(config, session, {
                  accessToken: () => accessToken(session),
                  chainId,
                  signer: 'fallback',
                }),
                {
                  chainId,
                  refusal: lapse_current,
                  session,
                },
              ),
            ),
          )
        return byChain.get(session)
      }

      /** Returns the account of the instance's session on `chainId`, or `undefined` while signed out. */
      function current(chainId: number) {
        const session = context.session.get()
        if (!session) return undefined
        return accountOf(session, chainId)
      }

      /**
       * Returns the account of the instance's session on `chainId` for a page whose retry renews the
       * access key: `current`'s account, whose `signTransaction` refuses an expired access key with
       * {@link AccessKeyExpiredError}, so the retry renews it before the node receives the
       * transaction. `renewing_accounts` caches it for each account of `current`, so both share the
       * access key's authorization.
       */
      function current_renewing(chainId: number) {
        const account = current(chainId)
        const session = context.session.get()
        if (!account || !session) return account
        let wrapped = renewing_accounts.get(account)
        if (!wrapped)
          renewing_accounts.set(
            account,
            (wrapped = expiring(account, {
              chainId,
              refusal: () => new AccessKeyExpiredError(),
              renews: true,
              session,
            })!),
          )
        return wrapped
      }

      /**
       * Returns the account that `get` returns now, whose `signTransaction` rejects with
       * {@link AccountChangedError} once the instance's session holds another user, or `get` returns
       * another account. The preparation of a transaction reads it, so the account that the
       * transaction was filled for signs it. Returns `undefined` while signed out.
       */
      function bind(get: () => LocalAccount | undefined) {
        const account = get()
        const session = context.session.get()
        if (!account || !session) return undefined
        const bound = {
          ...account,
          async signTransaction(
            ...args: Parameters<LocalAccount['signTransaction']>
          ): Promise<`0x${string}`> {
            // A prepared request that an app sends again is bound again at its fill, such as after
            // a retry renewed the access key, and that newer account signs it.
            const newer = (args[0] as { account?: unknown } | undefined)
              ?.account
            if (newer !== bound && isBound(newer))
              return await newer.signTransaction(...args)
            const latest = get()
            if (
              !Session.same(context.session.get(), session) ||
              !latest ||
              !Address.isEqual(latest.address, account.address)
            )
              throw new AccountChangedError()
            return await account.signTransaction(...args)
          },
        } as LocalAccount
        bounds.set(bound, session)
        return bound
      }

      /** Returns whether `account` is an account that `bind` returned. */
      function isBound(account: unknown): account is LocalAccount {
        return !!account && typeof account === 'object' && bounds.has(account)
      }

      /**
       * Returns whether `bound`, an account that `bind` returns now, holds the user and address of
       * `earlier`, an account that `bind` returned before.
       */
      function follows_bound(earlier: LocalAccount, bound: LocalAccount) {
        const session = bounds.get(earlier)
        return (
          !!session &&
          Session.same(bounds.get(bound), session) &&
          Address.isEqual(earlier.address, bound.address)
        )
      }

      /**
       * Returns a pinned account for `session` on `chainId`, so a delayed retry resend signs with
       * the access key that its check or grant authorized rather than a replacement access key
       * committed later, while still rejecting with {@link AccountChangedError} if the session
       * signs out or switches user or Tempo Account.
       */
      function pin(
        session: Session.Any,
        chainId: number,
        options: { renews: boolean },
      ): LocalAccount | undefined {
        const base = accountOf(session, chainId)
        if (!base) return undefined
        const account = options.renews
          ? (() => {
              let wrapped = renewing_accounts.get(base)
              if (!wrapped)
                renewing_accounts.set(
                  base,
                  (wrapped = expiring(base, {
                    chainId,
                    refusal: () => new AccessKeyExpiredError(),
                    renews: true,
                    session,
                  })!),
                )
              return wrapped
            })()
          : base
        const locked = {
          ...account,
          async signTransaction(
            ...args: Parameters<LocalAccount['signTransaction']>
          ): Promise<`0x${string}`> {
            const latest = current(chainId)
            if (
              !Session.same(context.session.get(), session) ||
              !latest ||
              !Address.isEqual(latest.address, account.address)
            )
              throw new AccountChangedError()
            return await account.signTransaction(...args)
          },
        } as LocalAccount
        pinned.set(locked, session)
        return locked
      }

      /** Returns whether `account` is an account that `pin` returned. */
      function isPinned(account: unknown): account is LocalAccount {
        return !!account && typeof account === 'object' && pinned.has(account)
      }

      /** Returns whether `bound` holds the user and address of `locked`, a pinned account. */
      function follows_pinned(locked: LocalAccount, bound: LocalAccount) {
        const session = pinned.get(locked)
        return (
          !!session &&
          Session.same(bounds.get(bound), session) &&
          Address.isEqual(locked.address, bound.address)
        )
      }

      /**
       * Returns the instance's error among the causes of `error`, as `lapsedCause` does. If it is a
       * refusal of `refuse`, it starts the read of the session, since the transaction has ended.
       */
      function surface(error: unknown) {
        const cause = lapsedCause(error)
        if (cause instanceof Error && lapses.has(cause)) {
          lapses.delete(cause)
          // A failed read keeps the session, as for the refusal of a signature.
          void context.session.load().catch(() => undefined)
        }
        return cause
      }

      /**
       * Returns the error of a transaction of the instance's access key that `lapsed` reports, and
       * starts a read of the session, which empties the expired session and revokes its refresh
       * token, so the status shows the sign-out.
       */
      function lapse_current() {
        const session = context.session.get()
        // The read takes the session's lock, which a caller can hold, such as a hook inside a
        // refresh. The refusal waits for no lock, and a failed read keeps the session.
        void context.session.load().catch(() => undefined)
        return lapse(session)
      }

      /**
       * Returns `account`, whose `signTransaction` rejects with `options.refusal` once the access key
       * that this app holds on `options.chainId`, in `options.session`, expired: outside a page, or,
       * with `options.renews`, on a page whose retry renews the access key. A transaction whose fields
       * are all given fills and estimates nothing, so `refuse` never sees it, and its signature comes
       * before its broadcast. The check reads the session that the account signs for, since
       * `session.get` empties an expired session while a caller can hold the account.
       */
      function expiring(
        account: LocalAccount | undefined,
        options: {
          chainId: number
          refusal: () => Error
          /** Whether a retry on the page renews the access key. Defaults to `false`. */
          renews?: boolean | undefined
          session: Pick<Session.Any, 'accessKey' | 'accessKeys'>
        },
      ) {
        const { chainId, refusal, renews = false, session } = options
        if ((page && !renews) || !account) return account
        return {
          ...account,
          async signTransaction(
            ...args: Parameters<LocalAccount['signTransaction']>
          ) {
            if (lapsed(session, { chainId })) throw refusal()
            return await account.signTransaction(...args)
          },
        } as LocalAccount
      }

      /**
       * Returns the token that pays the network fees of `options.account` for a transaction that
       * names no fee token and transfers only `options.tokens`: the account's fee token of the fee
       * manager, if it sets one, else the one transferred token if its currency is `USD`, else
       * pathUSD. Returns `undefined` without a set fee token if `options.tokens` is empty, or if the
       * read of the transferred token fails. Both reads run through `options.client` in one round.
       */
      async function payer(options: {
        account: `0x${string}`
        client: Client
        tokens: readonly `0x${string}`[]
      }) {
        const { account, tokens } = options
        // A client with an account sends each read as a transaction of that account, so the reads run
        // through one without it.
        const client = createClient({
          chain: chainOf(options.client.chain!.id),
          transport: custom(options.client, { retryCount: 0 }),
        })
        const [token, ...others] = tokens
        const single = others.length === 0 ? token : undefined
        const [preferred, metadata] = await Promise.all([
          Actions.fee.getUserToken(client, { account }),
          // A failed read of the token keeps the account's fee token.
          single &&
            Actions.token
              .getMetadata(client, { token: single })
              .catch(() => undefined),
        ])
        if (preferred) return preferred.address
        if (!token || (single && !metadata)) return undefined
        return metadata?.currency === 'USD' ? single : Addresses.pathUsd
      }

      /**
       * Returns whether `token` pays the network fees of `options.account` on the chain of
       * `options.chainId`, for a transaction that names no fee token: the account's fee token of the
       * fee manager, if it sets one, else whether `token` is a TIP-20 token of the `USD` currency.
       * Both reads run through `options.transport` in one round.
       */
      async function pays(
        token: `0x${string}`,
        options: {
          account: `0x${string}`
          chainId: number
          transport: Transport
        },
      ) {
        const { account, chainId, transport } = options
        const client = createClient({ chain: chainOf(chainId), transport })
        const [preferred, { currency }] = await Promise.all([
          Actions.fee.getUserToken(client, { account }),
          Actions.token.getMetadata(client, { token }),
        ])
        if (preferred) return Address.isEqual(preferred.address, token)
        return currency === 'USD'
      }

      /**
       * Returns the address of the token that pays the fees of the default client on the chain of
       * `chainId`: the options' `feeToken`, else the chain's, matching Viem's `createClient` and
       * chain hook. Returns `undefined` without one, or for a value that names no token.
       */
      function feeTokenOf(chainId: number) {
        const chain = chainOf(chainId)
        return Retry.feeToken({
          chain: {
            feeToken:
              resolve(chainId).feeToken ||
              (chain && 'feeToken' in chain ? chain.feeToken : undefined),
          },
        })
      }

      /**
       * Returns the fee allowance that a deposit of `token` holds besides a call, in base units:
       * {@link Retry.fees} if `options.feeToken` is `token`, or without `options.feeToken`, if
       * `token` pays the network fees of `options.account`, else `0n`. A failed read returns `0n`.
       * `options.paying`, a read of {@link pays} for `token` that already started, takes the place of
       * a read.
       */
      async function fee(
        token: `0x${string}`,
        options: {
          account: `0x${string}`
          chainId: number
          feeToken: `0x${string}` | undefined
          paying?: Promise<boolean> | undefined
          transport: Transport
        },
      ) {
        const { account, chainId, feeToken, transport } = options
        if (feeToken) return Address.isEqual(feeToken, token) ? Retry.fees : 0n
        const paying = await (options.paying ??
          pays(token, { account, chainId, transport }).catch(() => false))
        return paying ? Retry.fees : 0n
      }

      /**
       * Returns the limit of `options.token` that `accessKey` has left on the chain of
       * `options.chainId`, read through `options.transport` after the receipts of any
       * unconfirmed async sends on `accessKey`. Confirmed async sends are pruned; still-pending
       * async sends deduct their spend so a joined retry does not overspend before block inclusion.
       */
      async function remaining(
        accessKey: NonNullable<Session.Any['accessKey']>,
        options: {
          chainId: number
          pending: readonly Retry.PendingSpend[]
          signal: AbortSignal | undefined
          token: `0x${string}`
          transport: Transport
        },
      ): Promise<{ remaining: bigint | undefined; spent: boolean }> {
        const { chainId, pending, signal, token, transport } = options
        const { keyId } = accessKey.keyAuthorization
        const client = createClient({ chain: chainOf(chainId), transport })
        const signedEntry = accessKey.keyAuthorization.limits?.find((entry) =>
          Address.isEqual(entry.token, token),
        )
        const signedLimit =
          signedEntry !== undefined ? BigInt(signedEntry.limit) : undefined
        const limit = () =>
          Actions.accessKey.getRemainingLimit(client, {
            accessKey: keyId,
            account: accessKey.account,
            token,
          })
        // A receipt clears its reservation only from a limit read after it, so the limit holds its
        // spend. Without unconfirmed sends, both reads run in one round.
        const receipts = Promise.all(
          pending.map((entry) =>
            getTransactionReceipt(client, { hash: entry.hash }).catch(
              () => null,
            ),
          ),
        )
        const query = Promise.all([
          Actions.accessKey.getMetadata(client, {
            accessKey: keyId,
            account: accessKey.account,
          }),
          pending.length ? receipts.then(limit) : limit(),
          receipts,
        ]).then(
          ([metadata, limit, receipts]) =>
            [metadata, limit, ...receipts] as const,
        )
        // Prevent an unhandled rejection if `signal` aborts before the RPC calls settle.
        void query.catch(() => undefined)
        const read = await Signal.abortable(query, { signal }).catch(
          () => undefined,
        )
        const unconfirmed: Retry.PendingSpend[] = []
        let onChain: bigint | undefined
        if (read) {
          const [metadata, limit, ...receipts] = read
          const confirmed: `0x${string}`[] = []
          for (let index = 0; index < pending.length; index++) {
            if (receipts[index]) confirmed.push(pending[index]!.hash)
            else unconfirmed.push(pending[index]!)
          }
          if (confirmed.length) resends.confirm(keyId, confirmed)
          if (Address.isEqual(metadata.address, keyId))
            onChain = limit.remaining
        } else {
          unconfirmed.push(...pending)
        }
        if (unconfirmed.length > 0) {
          if (unconfirmed.some((entry) => entry.amount === undefined))
            return { remaining: 0n, spent: true }
          let reserved = 0n
          for (const entry of unconfirmed)
            if (entry.token && Address.isEqual(entry.token, token))
              reserved += entry.amount!
          if (reserved > 0n) {
            const base = onChain ?? signedLimit
            return {
              remaining:
                base !== undefined
                  ? base > reserved
                    ? base - reserved
                    : 0n
                  : undefined,
              spent: true,
            }
          }
        }
        return {
          remaining: onChain,
          spent:
            onChain !== undefined &&
            signedLimit !== undefined &&
            onChain < signedLimit,
        }
      }

      /**
       * Returns whether the chain of `options.chainId` holds `accessKey` with part of a limit spent,
       * read through `options.transport` in one round. A chain that does not hold the access key yet
       * holds no spending. Without a spent limit, the transaction needs more than a whole limit.
       * It reads only `options.limits`, the limits that count toward the refusal.
       */
      async function spent(
        accessKey: NonNullable<Session.Any['accessKey']>,
        options: {
          chainId: number
          limits: Retry.counted.ReturnType
          transport: Transport
        },
      ) {
        const { chainId, limits, transport } = options
        const { keyId } = accessKey.keyAuthorization
        const client = createClient({ chain: chainOf(chainId), transport })
        const [metadata, ...remaining] = await Promise.all([
          Actions.accessKey.getMetadata(client, {
            accessKey: keyId,
            account: accessKey.account,
          }),
          ...limits.map((entry) =>
            Actions.accessKey.getRemainingLimit(client, {
              accessKey: keyId,
              account: accessKey.account,
              token: entry.token,
            }),
          ),
        ])
        if (!Address.isEqual(metadata.address, keyId)) return false
        return limits.some(
          (entry, index) => remaining[index]!.remaining < BigInt(entry.limit),
        )
      }

      /**
       * Shows the screen that resolves `failure` of a transaction of the client of `chainId`, and
       * resolves once the transaction can send again. A deposit page opens for a balance, and a sign-in
       * for a new access key with the session's access key's limits and scopes, for an access key or
       * its limit. Outside a page, a device grant takes the place of both: for a balance, its funding
       * hint opens the deposit page after the approval, and the fix sets `options.screen.funding`,
       * which each call of the screen waits for. With `options.raise`, the limit of its token adds
       * its amount, and the sign-in
       * always shows, also for an expired access key. The new access key keeps the old one's
       * expiry while it is more than {@link approvalTime} ahead, and {@link depositLimit} more where a
       * deposit follows the approval. Otherwise it takes the instance's `accessKey` expiry.
       * Without one, it takes the old one's lifetime from now, as a renewal does, and at least that
       * time, or else the expiry that Tempo ID fills. A sign-in that returns another user or account
       * sets no session, and rejects.
       */
      async function fix(
        failure: Retry.Failure,
        options: {
          address: `0x${string}`
          /** The fee that a deposit holds besides the amount that the failure names, in base units. */
          allowance: Promise<bigint>
          chainId: number
          error: unknown
          /**
           * Holds the send of the call that started the screen, with the new access key's address,
           * at the approval. Absent for a call that sends again only after a deposit.
           */
          hold?: ((session: Session.Any) => void) | undefined
          /** The amount that the new access key's limit of its token adds to the old limit. */
          raise?: Retry.Spend | undefined
          /** The balance that a deposit needs, in the token's units. Absent for no deposit. */
          needs: Promise<bigint> | undefined
          /** The screen, whose `funding` the fix sets outside a page. */
          screen: Screen
          signal: AbortSignal | undefined
          /** The session that the call started with. Absent for a call without one. */
          state: Session.Any | undefined
        },
      ) {
        const {
          address,
          allowance,
          chainId,
          error,
          hold,
          needs,
          raise,
          screen,
          signal,
          state,
        } = options
        // The screens load from chunks of their own, so a bundle of the client holds them only once
        // a transaction fails.
        if (failure.kind === 'balance' && page) {
          const [Funding, allowed] = await Promise.all([
            import('../internal/FundingLoader.js'),
            allowance.catch(() => 0n),
          ])
          const result = await Funding.open(config, {
            address,
            chainId,
            mode: 'frame',
            signal,
            ...(failure.amount === undefined
              ? {}
              : {
                  amount: formatUnits(
                    parseUnits(failure.amount, 6) + allowed,
                    6,
                  ),
                  token: failure.token,
                }),
          })
          if (result?.status !== 'received')
            throw new RetryClosedError({ cause: error, kind: failure.kind })
          return
        }
        // Outside a page, the device grant's funding hint opens the deposit page after the
        // approval, for a Tempo Account that holds less than the hint. The hint is the balance that
        // the transaction needs. `fix_joined` rejects a failure that names no amount and token,
        // such as one of the fee token, before the screen.
        const funding =
          failure.kind === 'balance' && failure.token && needs
            ? { amount: await needs, token: failure.token }
            : undefined
        screen.funding = funding
        const before = context.session.get()
        // The new access key renews the live session's, and the retry sends from the live account. So
        // a session that changed to another user or account since the call started renews nothing.
        if (state && !holds(before, state, { chainId }))
          throw new RetryAccountError({ cause: error, kind: failure.kind })
        // The access key on the client's chain, else one on another chain, whose account and
        // permissions the new access key takes, such as after `switchChain`. A session that never
        // held an access key requests none.
        // Tempo ID holds no account of a local session, so neither its authorization nor its dialog
        // renews the access key: the app signs a new one with `local.signIn`. A guest session holds
        // no access key to renew.
        if (before && !Session.tempoId(before)) throw error
        const onChain = accessKeyOn(before, { chainId })
        const previous = onChain ?? before?.accessKey ?? before?.accessKeys?.[0]
        if (!before || !previous) throw error
        // A sign-in that named a resource in its own call holds tokens for that resource and its API
        // scopes, so the new sign-in names them again, and the resource's API accepts its tokens.
        const grant = Api.grant(config, before.accessToken)
        // An account that holds a live access key on the chain but signs nothing with it, such as
        // another app's access key by its public key, needs no new access key. An expired one renews.
        if (
          failure.kind === 'accessKey' &&
          failure.unsigned &&
          onChain &&
          !AccessKey_internal.expired(onChain)
        )
          throw error
        // The retry sends from the live account, so it sends only from the account that failed: the
        // account of the access key on the chain, or the account that a switch read there. An
        // account's address can differ by chain, so an access key on another chain names none. It is
        // read before the dialog, so a switch during the dialog changes nothing.
        const expected =
          onChain?.account ??
          (chainId === context.chain.get()
            ? before.account?.address
            : undefined)
        const authorization = KeyAuthorization.fromRpc(
          previous.keyAuthorization,
        )
        // The instance's `accessKey` resolves once for the sign-in, so its expiry and its limits come
        // from one result.
        const resolved = context.accessKey()
        // An access key that an earlier release signed with an expiry in milliseconds keeps neither its
        // expiry nor its lifetime, which a sign-in refuses, so the new access key takes the instance's
        // expiry, or the one that Tempo ID fills.
        const milliseconds =
          !!authorization.expiry && authorization.expiry >= 1_000_000_000_000
        // The wait for the approval, and for the deposit after it, which the transaction sends after.
        const waitTime = approvalTime + (funding ? depositLimit / 1_000 : 0)
        // `full`: whether Tempo ID granted the request without a shorter expiry, so the new access key
        // keeps the old one's lifetime. Absent for a request of no such lifetime. Tempo ID
        // refuses an approval after the requested expiry, so an old expiry that can pass while the
        // screen waits counts as expired.
        const { expiry, full } = ((): {
          expiry: Permissions.Permissions['expiry']
          full?: ((granted: Granted) => boolean) | undefined
        } => {
          if (
            authorization.expiry &&
            !milliseconds &&
            authorization.expiry > Math.floor(Date.now() / 1000) + waitTime
          ) {
            const requested = authorization.expiry
            return {
              expiry: requested,
              full: (granted) => granted.expiry >= requested,
            }
          }
          if (resolved) return { expiry: resolved.expiry }
          if (milliseconds) return { expiry: undefined }
          // An instance without `accessKey` renews an expired access key that the sign-in named for
          // the same lifetime, as `authorize` does, so the new access key lives no longer than the first.
          // A duration counts from the request, which a popup's Continue prompt can delay, so the
          // sign-in's own lifetime tells whether Tempo ID shortened it, to the second that can pass as
          // the request builds. A lifetime within `waitTime` can end while the screen waits, so the
          // request names `waitTime` in its place. An expiry that the request leaves out takes the
          // default of a day or Tempo ID's, which can exceed the first by far.
          if (previous.lifetime !== undefined) {
            const seconds = Math.max(previous.lifetime, waitTime)
            return {
              expiry: `${seconds}s` as Permissions.Duration,
              full: (granted) => (granted.lifetime ?? 0) >= seconds - 1,
            }
          }
          return { expiry: undefined }
        })()
        // On a chain without an access key, the instance's `accessKey` names the tokens by symbol,
        // which resolve on that chain. Without one, the other chain's limits and scopes apply.
        const configured = onChain ? undefined : resolved
        // An authorization without scopes makes any call.
        const accessKey: Permissions.Permissions = configured
          ? { ...configured, chainId }
          : {
              chainId,
              ...(expiry === undefined ? {} : { expiry }),
              // The old limit stays on top of the spend, since the fees of the access key spend
              // its limit of the fee token too.
              limits: authorization.limits?.map((entry) => ({
                limit:
                  raise && Address.isEqual(entry.token, raise.token)
                    ? entry.limit + raise.amount
                    : entry.limit,
                period: entry.period || undefined,
                token: entry.token,
              })),
              scopes: authorization.scopes ?? 'any',
            }
        // An expired access key renews through the browser's Tempo ID session with no screen, as a
        // restore at a mount does. A third-party app, a passkey that must sign, another user's
        // session, or no Tempo ID session falls back to the sign-in on Tempo ID's page. The headless
        // request names no `resource`, so an instance or a session with one renews on that page too.
        // The renewal is a restore, so a sign-in or a sign-out that completes first overtakes it. A
        // raised limit never renews with no screen, since only the user approves a higher limit. Only
        // a page holds the browser's Tempo ID session.
        const renewal =
          page &&
          !raise &&
          onChain &&
          AccessKey_internal.expired(onChain) &&
          config.resource === undefined &&
          grant.resource === undefined
            ? context.session.change({ restore: true })
            : undefined
        /** Renews the access key, or signs in on Tempo ID's page, and commits the new session. */
        const renew = async () => {
          // Tempo ID refuses the headless request for an account that only passkeys own, so the retry
          // sends none, and signs in on the page at once.
          const headlessly =
            renewal &&
            onChain &&
            Renewal.headless({ accessKey: onChain, session: before })
          const request = headlessly
            ? import('../internal/Actions.js')
                .then((Actions) =>
                  Actions.authorize(config, {
                    accessKey,
                    account: onChain?.account,
                    // The session's user most likely still holds the browser's Tempo ID session, so the
                    // renewal sends the authorization alone.
                    check: false,
                    // The renewed account's passkey signs through the instance's ceremony, as a restore's does.
                    getFn: config.getFn,
                    // The renewal keeps the session's organization, so Tempo ID refuses a user who left it.
                    organization: before.user?.organization?.id,
                  }),
                )
                .catch(() => undefined)
            : undefined
          /**
           * Ends a renewal that the retry does not keep. After a change that overtook it, the renewal's own
           * change ends it, as a restore's does: a sign-out revokes its refresh token, and a logout
           * that Tempo ID did not refuse, which can have revoked it already, sends no revocation, since
           * one would count as a reuse. After a newer sign-in, that change ends nothing, so the retry
           * revokes the token itself.
           */
          const end = async (result: NonNullable<Awaited<typeof request>>) => {
            const session = SignIn.toSession(result)
            if (renewal?.overtaken()) {
              await renewal.commit(session).catch(() => undefined)
              if (!context.session.get()) return
            }
            context.session.discard(session)
          }
          // A canceled retry stops waiting for the renewal, so it frees the chain's fix at once, and a
          // later transaction starts its own. The renewal that arrives after it ends.
          const renewed = await Signal.abortable(Promise.resolve(request), {
            signal,
          }).catch((reason: unknown) => {
            void request?.then((result) => (result ? end(result) : undefined))
            throw reason
          })
          // A sign-out that runs as the renewal arrives would end the session after its commit, whose new
          // change clears the signed-out mark. The decision waits for it, so the renewal yields to it.
          if (renewal) await context.session.ended()
          // Only the expired access key's user, organization, and account keep the renewal, so any
          // other renewal ends.
          const headless = Retry.keeps({
            expired: {
              account: onChain?.account,
              organization: before.user?.organization?.id,
              user: Session.subject(before),
            },
            renewed: renewed && {
              account: renewed.accessKey?.account,
              organization: renewed.user.organization?.id,
              user: renewed.user.id,
            },
          })
            ? renewed
            : undefined
          // Another retry's commit on another chain leaves this chain's access key, so only a change that
          // replaced it, such as a sign-in or a sign-out, supersedes the renewal.
          const current = accessKeyOn(context.session.get(), { chainId })
          const { action, revoke } = Retry.renewal({
            aborted: signal?.aborted ?? false,
            issued: renewed?.refreshToken !== undefined,
            kept: headless !== undefined,
            overtaken: renewal?.overtaken() ?? false,
            replaced:
              !current ||
              !onChain ||
              !Address.isEqual(
                current.keyAuthorization.keyId,
                onChain.keyAuthorization.keyId,
              ),
          })
          // The revocation runs beside the fallback or the rejection, which read nothing from it, so the
          // sign-in waits for no round trip. One without an answer is sent again at the next sign-out.
          if (revoke && renewed)
            context.session.discard(SignIn.toSession(renewed))
          if (action === 'abort') throw Signal.aborted(signal!)
          if (action === 'supersede') {
            if (renewed) await end(renewed)
            else await renewal?.check().catch(() => undefined)
            throw new SupersededError()
          }
          // The commit follows with no wait, so no change overtakes it, and it replaces the expired
          // session as a sign-in does, which revokes its refresh token.
          const change = context.session.change()
          const result =
            (action === 'commit' ? headless : undefined) ??
            (await (async () => {
              // Only an instance with the `device` plugin retries outside a page, and its `onCode`
              // shows the code.
              if (!page) {
                // The device grant names no organization, so its tokens never keep the session's.
                // The retry refuses before a device code, which the user would approve in vain.
                if (before.user?.organization)
                  return change.fail(
                    new RetryAccountError({ cause: error, kind: failure.kind }),
                  )
                const authorization = await deviceRequests.get(config)!({
                  // The new tokens keep the API audiences and the API scopes of the replaced session's
                  // tokens.
                  ...grant,
                  accessKey,
                  funding: funding && {
                    amount: formatUnits(funding.amount, 6),
                    token: funding.token,
                  },
                  signal,
                }).catch((reason: unknown) => {
                  // An aborted grant received no tokens, so the change ends nothing, except the
                  // session that Tempo ID refused.
                  if (signal?.aborted && !refusedSession(reason)) throw reason
                  // Only the user's denial closes the retry. A refusal of Tempo ID with a `reason`
                  // keeps its error.
                  if (
                    reason instanceof RequestError &&
                    reason.code === 'access_denied' &&
                    reason.reason === undefined
                  )
                    return change.fail(
                      new RetryClosedError({
                        cause: error,
                        denied: 'device',
                        kind: failure.kind,
                      }),
                    )
                  // A plugin without `onCode` cannot show the code, so the transaction rejects as it
                  // would without a retry.
                  if (
                    reason instanceof Error &&
                    reason.name === 'Plugins.device.OnCodeRequiredError'
                  )
                    return change.fail(error)
                  return change.fail(reason)
                })
                // The wait lets a poll in flight finish after every call left the retry. Its approval
                // then ends, and the session keeps its access key.
                if (signal?.aborted) {
                  context.session.discard(SignIn.toSession(authorization))
                  return change.fail(Signal.aborted(signal))
                }
                return authorization
              }
              const Dialog = await import('../internal/DialogActionsLoader.js')
              return await Dialog.signIn(config, {
                accessKey,
                // Tokens that Tempo ID issued before the abort still arrive, so the retry revokes
                // them.
                cancel: signal,
                mode: 'iframe',
                organization: before.user?.organization?.id,
                ...(grant.resource ? { resource: grant.resource } : {}),
                // The dialog's `scope` replaces the instance's, so it names both, as the device grant
                // adds the instance's.
                ...(grant.scope
                  ? {
                      scope: [
                        ...new Set([
                          ...config.scope.split(' '),
                          ...grant.scope.split(' '),
                        ]),
                      ].join(' '),
                    }
                  : {}),
              }).catch((reason: unknown) => {
                // An aborted sign-in received no tokens, so the change ends nothing, such as the
                // Tempo ID session that a sign-out kept, except the session that Tempo ID refused.
                if (signal?.aborted && !refusedSession(reason)) throw reason
                if (
                  reason instanceof DOMException &&
                  reason.name === 'AbortError'
                )
                  return change.fail(
                    new RetryClosedError({
                      cause: error,
                      kind: failure.kind,
                    }),
                  )
                // Only the user's denial on the page closes the retry. Another refusal of Tempo ID
                // keeps its error.
                if (
                  Retry.denied(reason, {
                    organization: before.user?.organization?.id,
                  })
                )
                  return change.fail(
                    new RetryClosedError({
                      cause: error,
                      denied: 'page',
                      kind: failure.kind,
                    }),
                  )
                return change.fail(reason)
              })
            })())
          const session = SignIn.toSession(result)
          // A replacement keeps the session's organization, as the device grant names none.
          if (
            !session.accessKey ||
            !Retry.accepts({
              expected,
              original: {
                organization: before.user?.organization?.id,
                user: Session.subject(before),
              },
              replacement: {
                account: session.accessKey.account,
                organization: session.user?.organization?.id,
                user: Session.subject(session),
              },
            })
          ) {
            // The instance keeps no session of the sign-in, so its refresh token ends.
            context.session.discard(session)
            return change.fail(
              new RetryAccountError({ cause: error, kind: failure.kind }),
            )
          }
          // A new access key that Tempo ID granted in full keeps the old one's lifetime, which a later
          // renewal requests. The time left until its expiry is shorter by the sign-in's latency, which
          // repeated retries would add up. A lifetime that ended before its sign-in's response counts
          // as none.
          const granted = KeyAuthorization.fromRpc(
            session.accessKey.keyAuthorization,
          )
          const { keyId } = session.accessKey.keyAuthorization
          const next =
            granted.expiry &&
            previous.lifetime !== undefined &&
            previous.lifetime > 0 &&
            full?.({
              expiry: granted.expiry,
              lifetime: session.accessKey.lifetime,
            })
              ? {
                  ...session,
                  accessKey: {
                    ...session.accessKey,
                    lifetime: previous.lifetime,
                  },
                }
              : session
          // The commit of the new access key's session, once it started. A call that leaves after it
          // started keeps that session, which the store and the instance already hold.
          let committing: Promise<void> | undefined
          /** Commits the session of the new access key. */
          const commit = async () => {
            if (signal?.aborted) {
              context.session.discard(next)
              return change.fail(Signal.aborted(signal))
            }
            // The call that started the screen sends again with the new access key, so a check of
            // the new access key's limit reads the chain after that send.
            hold?.(next)
            // The user's access keys on other chains stay, since this sign-in only adds an access
            // key on this chain. A switch during the sign-in leaves the session on another chain, so
            // the commit moves the new access key to `accessKeys`. They come from the latest session
            // of the same user, so a retry on another chain that committed during this one stays.
            const latest = context.session.get()
            const held = Session.same(latest, before) ? latest : before
            const others = [held.accessKey, ...(held.accessKeys ?? [])].filter(
              (entry): entry is NonNullable<typeof entry> =>
                !!entry && Number(entry.chainId) !== chainId,
            )
            // The session follows the instance's chain, so an access key on another chain, such as a
            // named chain's client, or after a switch during the sign-in, waits in `accessKeys`.
            const moved = InternalSession.toChain(
              others.length ? { ...next, accessKeys: others } : next,
              { chainId: context.chain.get() },
            )
            // An access key on another chain than the instance's leaves the account that the
            // instance read on its own chain in place.
            committing = change.commit(
              moved.accessKey ||
                moved === next ||
                Session.guest(moved) ||
                !Session.same(latest, moved) ||
                !latest.account ||
                latest.accessKey
                ? moved
                : { ...moved, account: latest.account },
            )
            await committing
          }
          // A send that a check let the replaced access key send again signs with the access key
          // that the session holds at its preparation. So the commit waits for those sends, up to
          // `sendLimit`, and the checks of the replaced access key run after the commit, which
          // read the new access key.
          const replaced = accessKeyOn(context.session.get(), { chainId })
            ?.keyAuthorization.keyId
          if (!replaced || Address.isEqual(replaced, keyId))
            return await commit()
          await resends
            .check(
              replaced,
              async (checkSignal) => {
                await resends.settled(replaced, {
                  signal: checkSignal,
                  timeout: sendLimit,
                })
                await commit()
              },
              { signal },
            )
            .catch(async (reason: unknown) => {
              if (committing) return await committing
              if (signal?.aborted) {
                context.session.discard(next)
                return change.fail(Signal.aborted(signal))
              }
              throw reason
            })
        }
        // A renewal is an authorization of the browser's Tempo ID session, so the status shows
        // `reauthorizing` with the expired session until the commit, as a renewal at a mount does.
        // It waits for no other tab's authorization, so its request starts at once, and a canceled
        // retry ends at once. Its change already yields to a change that overtakes it.
        if (renewal)
          return await context.session.authorize(renew, { lock: false })
        return await renew()
      }

      /**
       * Waits on `actor` until it settles, and resolves once it resolved. The screen serves each call
       * that waits on it, so one call's abort closes it only once no other call waits. A call without
       * a signal leaves only at a sign-out that ends its session. Rejects with the screen's error,
       * with the signal's reason, or with `SignedOutError` at that sign-out.
       */
      async function join(
        actor: machines.screen.Actor,
        options: {
          chainId: number
          signal: AbortSignal | undefined
          /** The session that the call started with. Absent for a call that no sign-out ends. */
          state: Session.Any | undefined
        },
      ) {
        const { chainId, signal, state } = options
        let refuse: (() => void) | undefined
        const signedOut = new Promise<never>((_, reject) => {
          refuse = () => reject(new SignedOutError())
        })
        const detach = () => {
          unlisten?.()
          signal?.removeEventListener('abort', leave)
        }
        const leave = () => {
          detach()
          actor.send({ type: 'call.leave' })
        }
        const end = () => {
          if (!state || holds(context.session.get(), state, { chainId })) return
          // The rejection precedes the close of the screen, so the call reports the sign-out.
          refuse?.()
          leave()
        }
        actor.send({ type: 'call.join' })
        const unlisten = state ? context.session.onSignOut(end) : undefined
        signal?.addEventListener('abort', leave, { once: true })
        try {
          const snapshot = await Promise.race([
            signedOut,
            waitFor(actor, machines.settled),
          ])
          // Each call left a screen that closed for none, this one too.
          if (signal?.aborted) throw Signal.aborted(signal)
          if (!machines.resolved(snapshot)) throw snapshot.context.error
        } finally {
          detach()
        }
      }

      /**
       * Resolves once `options.address` holds `funding` on the chain of `options.chainId`, read every
       * {@link depositInterval}. The poll of a device grant returns at the approval, before any
       * deposit. A read that fails, such as for a rate limit, counts as no deposit yet. Rejects with
       * `RetryClosedError` after {@link depositLimit}, and with the reason of `options.signal` at
       * its abort.
       */
      async function deposited(
        funding: NonNullable<Screen['funding']>,
        options: {
          address: `0x${string}`
          chainId: number
          /** The error of the failure, which the rejection names as its cause. */
          error: unknown
          /** Ends the loop, and clears its timer. */
          signal: AbortSignal
          transport: Transport
        },
      ) {
        const { address, chainId, error, signal, transport } = options
        const client = createClient({ chain: chainOf(chainId), transport })
        const deadline = Date.now() + depositLimit
        const funded = async () => {
          const balance = await Actions.token
            .getBalance(client, {
              account: address,
              decimals: 6,
              token: funding.token,
            })
            .catch(() => undefined)
          return balance !== undefined && balance.amount >= funding.amount
        }
        while (!(await funded())) {
          if (Date.now() >= deadline)
            throw new RetryClosedError({ cause: error, kind: 'balance' })
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer)
              reject(Signal.aborted(signal))
            }
            const timer = setTimeout(() => {
              signal.removeEventListener('abort', abort)
              resolve()
            }, depositInterval)
            if (signal.aborted) abort()
            else signal.addEventListener('abort', abort, { once: true })
          })
        }
      }

      /**
       * Resolves `failure` of a transaction or a payment that the session's access key sent on the
       * chain of `options.chainId`, and resolves once it can send again, with the end of the hold of
       * that send, which the retry calls once the send settles. Concurrent failures that one screen
       * resolves share it: a deposit of one token to one account on one chain, or one sign-in on one
       * chain.
       * A spent limit requests a higher limit for a send above the whole limit that Viem's error
       * names. It rejects with `options.error`, without a screen, for a call above the whole limit
       * without that error, and for a refusal without an amount when the access key spent none of
       * its limits. It resolves without a screen once an earlier sign-in replaced the access key, and
       * the limit that the chain holds for the new access key holds the spend.
       * Outside a page, a deposit shares the sign-in, then waits for its own balance. It rejects with
       * `options.error` for a balance without an amount and token, and with `RetryAccountError` once
       * the session holds another user or account.
       */
      async function fix_joined(
        failure: Retry.Failure,
        options: {
          /** The Tempo Account that a deposit funds. */
          address: `0x${string}`
          chainId: number
          /** The error of the failure, which a rejection throws or names as its cause. */
          error: unknown
          /** The resolved fee token address of the client that sent the call. */
          feeToken: `0x${string}` | undefined
          /**
           * Whether the failure's `amount` holds the fee already, such as a shortfall that a shared
           * deposit left. Defaults to `false`.
           */
          inclusive?: boolean | undefined
          /** The call's first argument, such as a transfer's `amount` and `token`. Absent for a payment. */
          parameters: unknown
          /**
           * The read of whether the token of the named spend pays fees, from an earlier pass of the
           * same failure. Absent before a read.
           */
          paying?: Promise<boolean> | undefined
          /** Whether the relay's fee payer pays the fees of the call's transactions. */
          relayed: boolean
          /** Whether the client renews an expired access key on a page. */
          renews?: boolean | undefined
          signal: AbortSignal | undefined
          /** The session that the call started with. */
          state: Session.Any | undefined
          /** Reads the spending of the access key on the chain. */
          transport: Transport
        },
      ): Promise<Retry.Held | undefined> {
        const { address, chainId, error, parameters, signal, transport } =
          options
        const renews = options.renews ?? false
        // A new access key with the same limits sends no more than a whole limit, so a call above
        // a whole limit requests a higher limit of its token, if Viem's error names the spend. A
        // call above a whole limit without that error, or a refusal without an amount when the
        // access key spent none of its limits, rejects with its own error, before it joins a
        // sign-in that another call started. A call that names its amount and limited token
        // decides without a read. The check reads the access key that the call started with,
        // which failed.
        const before = options.state
        const current = accessKeyOn(before, { chainId })
        // A new access key resolves no refusal to sign of a live access key on the chain, so the call
        // also joins no sign-in that another call started.
        if (
          failure.kind === 'accessKey' &&
          failure.unsigned &&
          current &&
          !AccessKey_internal.expired(current)
        )
          throw error
        // The final transaction pays this fee even if a relay declined sponsorship.
        const preflight =
          failure.kind === 'limit' ? failure.preflight : undefined
        const named = preflight ?? Retry.refused(error, { parameters })
        // Only Viem's error tells a refusal of the fee payment from one of the spend, so a spend
        // that only the transaction request names raises a limit only above its whole limit, or
        // within a fee allowance of it when that token pays fees.
        const requested =
          named !== undefined && Retry.refused(error) === undefined
        // The amount that the new access key's limit of its token adds to the old limit.
        let raise: Retry.Spend | undefined
        const feeToken =
          preflight?.token ??
          Retry.feeToken(parameters, {
            fallback: options.feeToken,
          })
        const sponsored =
          !preflight &&
          Retry.sponsored(parameters, {
            account: address,
            relayed: options.relayed,
          })
        // Whether `limits` hold a named spend within a fee allowance of its whole limit, which the
        // fee takes. The limit of a token that pays the transaction's fee pays the fee too: the
        // call's `feeToken`, its `chain.feeToken`, or the client's, else the account's fee token of
        // the fee manager, else the token of the spend if it is a `USD` stablecoin. A relay or
        // distinct `feePayer` pays no fee from the account. Only that band reads the token.
        let paying = options.paying
        const band = async (
          limits: Parameters<typeof Retry.within>[0],
          bandSignal?: AbortSignal,
        ) =>
          !!named &&
          !sponsored &&
          !Retry.within(limits, { fees: Retry.fees, parameters: named }) &&
          (feeToken
            ? Address.isEqual(feeToken, named.token)
            : await Signal.abortable(
                (paying ??= pays(named.token, {
                  account: address,
                  chainId,
                  transport,
                }).catch(() => false)),
                { signal: bandSignal },
              ).catch(() => false))
        // Returns the session, once it holds the user and account that failed. The retry sends only
        // from the account that failed, and the session can change to another user or account
        // during the read of `band`.
        const same = () => {
          const after = context.session.get()
          const next = accessKeyOn(after, { chainId })
          if (
            !before ||
            !current ||
            !next ||
            !Session.same(after, before) ||
            !Address.isEqual(next.account, current.account)
          )
            throw new RetryAccountError({ cause: error, kind: failure.kind })
          return after
        }
        // The retry sends from the live account, so it sends only while the session holds the user
        // and account that the call started with.
        const held = () => {
          if (before && !holds(context.session.get(), before, { chainId }))
            throw new RetryAccountError({ cause: error, kind: failure.kind })
        }
        // Whether the token of the named spend pays the call's fees, once read. The read starts here
        // and settles before a hold, which follows a read of the limit or a sign-in. Unread, a hold
        // reserves the fee allowance.
        let charged: boolean | undefined
        if (named && !sponsored && !feeToken)
          void (paying ??= pays(named.token, {
            account: address,
            chainId,
            transport,
          }).catch(() => false)).then((value) => {
            charged = value
          })
        // The spend recorded on a resend hold if the retried send is an async transaction.
        const holdSpend = (): Retry.Spend | undefined =>
          named
            ? {
                amount:
                  named.amount +
                  (!sponsored &&
                  (feeToken
                    ? Address.isEqual(feeToken, named.token)
                    : charged !== false)
                    ? Retry.fees
                    : 0n),
                token: named.token,
              }
            : undefined
        // Holds the call's send with the session's access key, once the checks of that access key
        // before it settled, and returns the end of the hold. With `checks`, a named spend of a
        // refused limit waits for the sends that hold the access key, such as that of the call that
        // started a sign-in, and the limit that the chain holds after their spend decides. Returns
        // `undefined` for a spend above that limit, with the fee that the band holds. A commit
        // during the check replaced the access key, so the check runs again.
        const resend = async (
          checks: boolean,
        ): Promise<
          | { held: Retry.Held; status: 'ok' }
          | { spent: `0x${string}` | undefined; status: 'refused' }
        > => {
          held()
          const session_current = context.session.get()
          const next = accessKeyOn(session_current, { chainId })
          if (!next) return { held: () => undefined, status: 'ok' }
          const { keyId } = next.keyAuthorization
          const result = await resends
            .check(
              keyId,
              async (checkSignal) => {
                if (checks && failure.kind === 'limit' && named) {
                  await resends.settled(keyId, {
                    signal: checkSignal,
                    timeout: sendLimit,
                  })
                  if (signal?.aborted) throw Signal.aborted(signal)
                  const read = await remaining(next, {
                    chainId,
                    pending: resends.pending(keyId),
                    signal: checkSignal,
                    token: named.token,
                    transport,
                  })
                  if (signal?.aborted) throw Signal.aborted(signal)
                  const limits = Retry.rest(next.keyAuthorization.limits, {
                    remaining: read.remaining,
                    token: named.token,
                  })
                  const fits =
                    Retry.within(limits, { parameters: named }) !== false &&
                    !(await band(limits, checkSignal))
                  if (signal?.aborted) throw Signal.aborted(signal)
                  same()
                  if (!fits)
                    return {
                      spent: read.spent ? keyId : undefined,
                      status: 'refused' as const,
                    }
                }
                if (signal?.aborted) throw Signal.aborted(signal)
                held()
                const latestSession = context.session.get()
                const latest = accessKeyOn(latestSession, { chainId })
                if (
                  !latest ||
                  !Address.isEqual(latest.keyAuthorization.keyId, keyId)
                )
                  return { status: 'replaced' as const }
                // A check that timed out rejected already, so nothing would end its hold.
                if (checkSignal.aborted) throw checkSignal.reason
                const release = resends.hold(keyId, { spend: holdSpend() })
                const pinnedAccount = latestSession
                  ? pin(latestSession, chainId, { renews })
                  : undefined
                return {
                  held: pinnedAccount
                    ? { account: pinnedAccount, release }
                    : release,
                  status: 'ok' as const,
                }
              },
              { signal, timeout: sendLimit },
            )
            .catch((reason: unknown) => {
              if (signal?.aborted) throw Signal.aborted(signal)
              if (reason instanceof RetryAccountError) throw reason
              // A check timeout frees the queue; take a fresh hold on the live session if still same.
              held()
              const latestSession = context.session.get()
              const latest = accessKeyOn(latestSession, { chainId })
              if (!latest)
                return { held: () => undefined, status: 'ok' as const }
              const release = resends.hold(latest.keyAuthorization.keyId, {
                spend: holdSpend(),
              })
              const pinnedAccount = latestSession
                ? pin(latestSession, chainId, { renews })
                : undefined
              return {
                held: pinnedAccount
                  ? { account: pinnedAccount, release }
                  : release,
                status: 'ok' as const,
              }
            })
          if (result.status === 'replaced') {
            held()
            return await resend(checks)
          }
          return result
        }
        // Sends again with the access key that another call's sign-in granted, if its limit holds
        // the call's spend, else signs in again from it.
        const again = async (): Promise<Retry.Held | undefined> => {
          const checked = await resend(true)
          if (checked.status === 'ok') return checked.held
          return await fix_joined(
            failure.kind === 'limit' && checked.spent
              ? { ...failure, spent: checked.spent }
              : failure,
            {
              ...options,
              paying,
              state: same(),
            },
          )
        }
        if (failure.kind === 'limit' && before && current) {
          // A sign-in that ended since the call started replaced the access key, which the retry
          // sends with, so a second sign-in would replace it again. The retry sends only from the
          // account that failed. A refresh in another tab saves a copy of the same access key,
          // which is no replacement.
          const replaced = () => {
            const after = context.session.get()
            const next = accessKeyOn(after, { chainId })
            if (
              next &&
              Address.isEqual(
                next.keyAuthorization.keyId,
                current.keyAuthorization.keyId,
              )
            )
              return false
            if (
              !Session.same(after, before) ||
              !next ||
              !Address.isEqual(next.account, current.account)
            )
              throw new RetryAccountError({
                cause: error,
                kind: failure.kind,
              })
            return true
          }
          if (replaced()) return await again()
          // The call's own `amount` counts only without Viem's error, since a fee refusal, or the
          // amount of a mint or a DEX call, is not the limited spend. A refusal that names no spend,
          // with Viem's error or without it, can be one of the fee payment, which a new access key
          // resolves.
          // The new access key holds no spend, so only the whole limit decides its limit, also for
          // a call whose spend the rest of another call's new access key did not hold.
          const limits = current.keyAuthorization.limits
          // The node's bare refusal, with no revert data, refuses the fee, so only the limit of the fee
          // token counts. A new access key holds the tokens of the old one's limits, so it pays no fee
          // in a token outside them. A refusal with revert data names a spent limit, which a new
          // access key resolves, also when a sponsor that the plugin's `transport` reaches pays the fee.
          const refusedFee =
            Retry.bare(error) === 'SpendingLimitExceeded' && !sponsored
              ? feeToken
              : undefined
          if (
            refusedFee &&
            limits?.length &&
            !limits.some((entry) => Address.isEqual(entry.token, refusedFee))
          )
            throw error
          const within = Retry.within(limits, {
            parameters: named === undefined ? parameters : named,
          })
          // A named spend within the whole limit, whose fee the limit pays too, needs a higher limit.
          // A spend above it leaves the old limit for the fee, which a limit below the fee allowance
          // does not hold.
          const fee =
            (within === true ||
              (within === false &&
                Retry.within(limits, {
                  parameters: { amount: Retry.fees, token: named?.token },
                }) === false)) &&
            (await band(limits))
          // Only a spend that Viem's error or a transaction request's transfer names raises a limit,
          // since the call's own `amount` can be that of a mint or a DEX call, which spends none of
          // the limit. A named spend within the whole limit, whose fee the limit pays too, raises it
          // by the fee allowance alone, since a sponsor or another token can pay the fee.
          raise = named
            ? Retry.raise(named, {
                band: fee,
                limits,
                within,
              })
            : undefined
          if (
            !raise &&
            (within === false ||
              ((within === undefined || requested) &&
                !(
                  failure.spent &&
                  Address.isEqual(failure.spent, current.keyAuthorization.keyId)
                ) &&
                !(await spent(current, {
                  chainId,
                  limits: Retry.counted(current.keyAuthorization, {
                    refused: requested ? undefined : named,
                  }).filter(
                    (entry) =>
                      !refusedFee || Address.isEqual(entry.token, refusedFee),
                  ),
                  transport,
                }).catch(() => true))))
          )
            throw error
          if (replaced()) return await again()
          // Another process on the store, such as a second run of a CLI, signs in and signs out without
          // a message to this one, so the store can hold a new access key whose limit holds the
          // spend. The read precedes the screen, so the user approves no second access key. A failed
          // read keeps the instance's session.
          if (!DefaultStore.messaged(config.store)) {
            await Signal.abortable(
              context.session.reload({ hooks: true }).catch(() => undefined),
              { signal },
            )
            if (!context.session.get()) throw new SignedOutError()
            if (replaced()) return await again()
          }
        }
        // Outside a page, a deposit signs in, so it sends only from the user and account that
        // failed, as a limit does. Its funding hint is the balance that the transaction needs, so a
        // failure that names no amount and token, such as one of the fee token, rejects before it
        // joins a sign-in.
        if (failure.kind === 'balance' && !page) {
          if (failure.amount === undefined || !failure.token) throw error
          same()
        }
        /** Resolves with the balance of `token` that the deposit's account holds. */
        const read = async (token: `0x${string}`) => {
          const balance = await Actions.token.getBalance(
            createClient({ chain: chainOf(chainId), transport }),
            // TIP-20 tokens hold 6 decimals, so the read sends no `decimals` call.
            { account: address, decimals: 6, token },
          )
          return balance.amount
        }
        // The balance that a deposit needs: the balance at the refusal plus the amount that it
        // lacks, and at least the `required` balance of the refusal. The node names `required`
        // against the balance within the transaction, which earlier calls of a batch spend, and a
        // send between the refusal and the read changes the balance. The read runs beside the
        // screen, so it adds no round trip to a deposit page.
        // The fee that the deposit holds besides the balance that the node names, which names the
        // call alone. The fee token pays the fee: the call's `feeToken`, its `chain.feeToken`, or
        // the client's, else the account's fee token of the fee manager, else the token of the
        // refusal if it is a `USD` stablecoin. A relay or
        // distinct `feePayer` pays no fee from the account. A shortfall that a shared deposit left
        // holds the fee already. The read runs beside the balance read and the screen's chunk.
        const allowance =
          failure.kind === 'balance' &&
          failure.token &&
          !sponsored &&
          !options.inclusive
            ? fee(failure.token, {
                account: address,
                chainId,
                feeToken,
                // The read of whether the named spend's token pays the fees, which started above,
                // answers for the same token.
                paying:
                  named && Address.isEqual(named.token, failure.token)
                    ? paying
                    : undefined,
                transport: options.transport,
              })
            : Promise.resolve(0n)
        // A failed balance read falls back to 0n only for a single direct TIP-20 transfer or MPP
        // payment whose refusal names required, where required + allowed is the exact minimum
        // balance. Batches and arbitrary contract calls can spend the token before reverting, so
        // required alone can sit below the account's balance.
        const fallback = (() => {
          if (
            failure.kind !== 'balance' ||
            !failure.token ||
            failure.required === undefined
          )
            return false
          if (parameters === undefined) return true
          const needed = parseUnits(failure.required, 6)
          if (
            named &&
            Address.isEqual(named.token, failure.token) &&
            named.amount === needed
          )
            return true
          if (typeof parameters !== 'object' || parameters === null)
            return false
          const call = parameters as {
            address?: unknown
            amount?: unknown
            calls?: unknown
            data?: unknown
            from?: unknown
            functionName?: unknown
            to?: unknown
            token?: unknown
          }
          return (
            call.address === undefined &&
            call.calls === undefined &&
            call.data === undefined &&
            call.from === undefined &&
            call.functionName === undefined &&
            typeof call.amount === 'bigint' &&
            call.amount === needed &&
            typeof call.to === 'string' &&
            typeof call.token === 'string' &&
            Address.validate(call.token, { strict: false }) &&
            Address.isEqual(call.token, failure.token)
          )
        })()
        const needs =
          failure.kind === 'balance' &&
          failure.amount !== undefined &&
          failure.token
            ? Promise.all([
                fallback
                  ? read(failure.token).catch(() => 0n)
                  : read(failure.token),
                allowance,
              ]).then(([balance, allowed]) => {
                const total = balance + parseUnits(failure.amount!, 6) + allowed
                const required =
                  failure.required === undefined
                    ? 0n
                    : parseUnits(failure.required, 6) + allowed
                return total > required ? total : required
              })
            : undefined
        needs?.catch(() => undefined)
        // A new access key resolves a spent limit and a missing access key at once, and a second
        // sign-in would end the first. A deposit funds one Tempo Account, so a payment of another
        // account, such as a payer's named `account`, shows a deposit page of its own. Outside a
        // page, a deposit starts a device grant for a new access key too, so it shares the sign-in.
        const key =
          failure.kind === 'balance' && page
            ? `balance:${chainId}:${address.toLowerCase()}:${failure.token ?? ''}`
            : `signIn:${chainId}`
        if (signal?.aborted) throw Signal.aborted(signal)
        held()
        // A screen that each of its calls left closes, so a later call opens a screen of its own.
        const joined = fixes.get(key)
        const shared = joined && !machines.settled(joined.getSnapshot())
        const screen: Screen = { address, failure }
        // The hold of the call's send with the new access key of its own screen, which the fix takes
        // at the approval, while the call still waits. A deposit's call sends only after the
        // deposit, so it holds the access key then.
        let sending: Retry.Held | undefined
        const actor = shared
          ? joined
          : createActor(
              machines.screen.provide({
                actors: {
                  show: fromPromise((args) =>
                    fix(failure, {
                      address,
                      allowance,
                      chainId,
                      error,
                      hold:
                        failure.kind === 'balance'
                          ? undefined
                          : (grantedSession) => {
                              if (!signal?.aborted) {
                                const grantedKey = accessKeyOn(grantedSession, {
                                  chainId,
                                })?.keyAuthorization.keyId
                                if (!grantedKey) return
                                const release = resends.hold(grantedKey, {
                                  spend: holdSpend(),
                                })
                                const pinnedAccount = pin(
                                  grantedSession,
                                  chainId,
                                  { renews },
                                )
                                sending = pinnedAccount
                                  ? { account: pinnedAccount, release }
                                  : release
                              }
                            },
                      needs,
                      raise,
                      screen,
                      signal: args.signal,
                      state: before,
                    }),
                  ),
                },
              }),
            ).start()
        fixes.set(key, actor)
        if (!shared) resolving.set(actor, screen)
        try {
          try {
            await join(actor, { chainId, signal, state: before })
          } finally {
            // A call that a sign-out ended leaves the screen open for the calls that still wait.
            if (
              fixes.get(key) === actor &&
              machines.settled(actor.getSnapshot())
            )
              fixes.delete(key)
          }
          held()
        } catch (reason) {
          // A call that left, or whose session changed, sends nothing again.
          if (typeof sending === 'function') sending()
          else sending?.release()
          throw reason
        }
        if (failure.kind !== 'balance') {
          // A sign-in that another call started requests that call's limits, which can be below
          // this call's spend, and that call spends part of them.
          if (shared) return await again()
          if (sending) return sending
          const res = await resend(false)
          return res.status === 'ok' ? res.held : undefined
        }
        const resolved = resolving.get(actor)!
        // Outside a page, the screen settles at the approval of its grant, so a limit that shares
        // the grant does not wait. Each balance of the deposit's token and account waits for one
        // read loop of the screen, with its own signal. The session can change to another user or
        // account during the wait.
        if (
          resolved.funding &&
          failure.token &&
          Address.isEqual(resolved.funding.token, failure.token) &&
          Address.isEqual(resolved.address, address)
        ) {
          const funding = resolved.funding
          // A call that arrives after every earlier call left, or after the wait ended without the
          // deposit, starts the wait again.
          const current = resolved.deposit?.getSnapshot()
          const deposit =
            current &&
            (!machines.settled(current) || machines.resolved(current))
              ? resolved.deposit!
              : createActor(
                  machines.screen.provide({
                    actors: {
                      show: fromPromise((args) =>
                        deposited(funding, {
                          address,
                          chainId,
                          error,
                          signal: args.signal,
                          transport,
                        }),
                      ),
                    },
                  }),
                ).start()
          resolved.deposit = deposit
          await join(deposit, { chainId, signal, state: before })
          same()
        }
        // The deposit of its own screen funds the call.
        if (resolved === screen) {
          const res = await resend(false)
          return res.status === 'ok' ? res.held : undefined
        }
        // A balance can join a screen whose deposit funds another amount, or, outside a page, the
        // grant of another failure, which funds another token or account, or none. A deposit can
        // hold more than its screen asked for, and the screen's own call can spend it first, so
        // the call reads the balance, and resends once it holds the balance that it needs.
        // Otherwise it starts a screen of its own for the amount that it still lacks. A failed
        // read resends, as a call without a read of its need does.
        const lacking = await (async () => {
          const need = await needs?.catch(() => undefined)
          if (need === undefined || !failure.token) return undefined
          const balance = await read(failure.token).catch(() => undefined)
          return balance === undefined ? undefined : need - balance
        })()
        if (lacking === undefined || lacking <= 0n) {
          if (!page) same()
          const res = await resend(false)
          return res.status === 'ok' ? res.held : undefined
        }
        // A deposit page signs in for no access key, so the call's session, such as none for a
        // payer's named `account`, stays.
        return await fix_joined(
          { ...failure, amount: formatUnits(lacking, 6) },
          {
            ...options,
            inclusive: true,
            state: page ? options.state : same(),
          },
        )
      }

      /**
       * Returns the kinds of failure that retry: the plugin's `retry`, with the call's `retry` over
       * it, or `false` for none. Outside a page, only the device grant of an instance with the
       * `device` plugin resolves a failure, and only a balance or a spent limit.
       */
      function kinds(
        plugin: viem.RetryOptions,
        call: viem.RetryOptions | undefined,
      ) {
        const merged = merge(plugin, call)
        if (merged === false || (!page && !deviceRequests.has(config)))
          return false
        const value = merged === true ? {} : merged
        return page ? value : { ...value, accessKey: false }
      }

      /** Returns a new client with `overrides`. */
      function create(
        overrides: viem.Overrides = {},
        options: {
          payer?: Transport
          /** Returns the rejection when the signal of the retry ends its wait for a fix. */
          reason?: typeof Signal.aborted
          /** Ends each transaction of the client that did not send yet. */
          signal?: AbortSignal | undefined
        } = {},
      ): viem.Client {
        const {
          chainId = config.chainId,
          retry: retryOverride,
          session: fixed,
          transport,
          ...clientOptions
        } = overrides
        const { signal } = options
        // A connection lists every access key that the API holds in `accessKeys`, its `accessKey`
        // too, while a session lists there its access keys of other chains. So only the `accessKey`
        // of a connection signs.
        const session =
          fixed && 'resource' in fixed ? { accessKey: fixed.accessKey } : fixed
        const chain = chainOf(chainId)
        if (!chain)
          throw new Error(
            `Invalid chain: ${chainId} is not a Tempo chain, and its options name no \`chain\`. Return its definition as \`chain\`.`,
          )
        const {
          accessTokens: _accessTokens,
          chain: _chain,
          relay: _relay,
          retry: retryDefault = true,
          transport: _transport,
          ...defaults
        } = resolve(chainId)
        // Only a page or the `device` plugin shows the screens, and only for the session's account,
        // since a fixed session signs on a backend.
        const retries = session ? false : kinds(retryDefault, retryOverride)
        // On a page, a retry of `accessKey` renews an expired access key, so neither the transport nor
        // the account lets a transaction of that access key reach the node.
        const renews = Boolean(page && retries && retries.accessKey !== false)
        const reads = (() => {
          // A fixed session's client sends no token of the instance's session to the relay route.
          const value = watch(
            transport ??
              options.payer ??
              own.transport(chainId, { token: !session }),
            { chainId, signal },
          )
          // The clock shows an expired access key, so its transaction never reaches the node, which
          // would refuse it. Outside a page, no retry renews it, so its transaction is refused. On a
          // page, a retry of `accessKey` renews it. Without that retry, a page's transport sends it.
          // Every transport marks each refusal, so `pay` tells a refusal that the payment page takes,
          // or that throws `PageRequiredError` outside a page, from a failure that the node may have
          // taken.
          const sent = (() => {
            if (!page) return refuse(value, { chainId, session })
            if (renews) return refuse(value, { chainId, renews: true })
            return value
          })()
          return retry.transport(sent)
        })()
        // The account of the instance's session on the chain, which a client without a fixed session
        // reads at each use.
        const session_account = () => {
          if (renews) return current_renewing(chainId)
          const account = current(chainId)
          if (!account || page) return account
          if (context.session.status.get().status !== 'signedOut')
            return account
          // Outside a page, no retry renews a held session that expired, so its account reads as
          // signed out, as the status does. Viem reads the account before it wraps an action's
          // errors, so a standalone action rejects with `Accounts.SignedOutError`. The read of the
          // session empties it, as the refusal of a transaction does.
          void context.session.load().catch(() => undefined)
          return undefined
        }
        const account = (() => {
          if (!session)
            return Signer.live(session_account, {
              // A transaction that a preparation bound signs with the account that it was filled
              // for.
              bound: (transaction) => {
                const bound = (transaction as { account?: unknown } | undefined)
                  ?.account
                return isBound(bound) || isPinned(bound) ? bound : undefined
              },
              // A renewal of an expired session holds no session, and `session.get` returns
              // its result, as it does in `pending`.
              pending: () => {
                const { status } = context.session.status.get()
                return status === 'pending' || status === 'reauthorizing'
              },
              // A new user's session can hold no Tempo Account, which a sign-in with an access key
              // creates.
              signedIn: () =>
                context.session.status.get().status === 'signedIn',
              stateless: DefaultStore.none(context.config.store),
            })

          // A fixed session signs on a backend, which holds no Tempo ID session for its owner.
          // A backend holds no instance session, so the client starts the read of the mark. Its first
          // transaction waits for the read, up to `markReadLimit`, then attaches the authorization
          // only if the mark is absent.
          hydrate(session)
          const fixed = track(
            expiring(
              Signer.fromSession(config, session, {
                chainId,
                signer: 'accessKey',
              }),
              { chainId, refusal: () => lapse_fixed(session), session },
            ),
          )
          if (!fixed) throw new AccessKeyRequiredError()
          return fixed
        })()
        const client = build(
          {
            ...defaults,
            ...clientOptions,
            account,
            chain: coordinate(chain, {
              account,
              bind: session ? undefined : () => bind(session_account),
              // The refusal matches that of the account's `signTransaction`: an expired access key
              // that this app holds rejects as `expiring` rejects it, and any other case as
              // `Signer.fromSession`'s account does.
              refusal: () => {
                if (!lapsed(session ?? context.session.get(), { chainId }))
                  return new AccessKeyRequiredError()
                if (session) return lapse_fixed(session)
                if (renews) return new AccessKeyExpiredError()
                if (!page) return lapse_current()
                return new AccessKeyRequiredError()
              },
              // Another process on the store, such as another replica on `Store.postgres`, signs
              // with the same access key, and no memory shows its transactions to this instance.
              shared: Boolean(session) || (!page && !!resolve(chainId).shared),
              signal,
            }),
            transport: reads,
          },
          { verifier: tokens },
        )
        const payer = () => Token.payer(context, { chainId })
        // Only a page shows the payment page, and only for the session's account. A call that names
        // an `account` signs with it.
        const remote = (parameters: Token.transfer.Parameters) =>
          !parameters.account &&
          Token.ownerSends(context.session.get(), { chainId })
        /**
         * Returns `parameters` with the user's passkey as the approving owner. The stored operation
         * names its account, so an approval by `hash` alone signs with the passkey as `account`.
         */
        const approve = async (parameters: Coordinated) => {
          const { account, hash } = parameters
          const signer = await owner(client, {
            account:
              account && typeof account === 'object'
                ? (account as Account.ConfigurableAccount)
                : undefined,
            chainId,
            hash,
          })
          return account === undefined
            ? { ...parameters, account: signer }
            : { ...parameters, owner: signer }
        }
        const extended = client.extend((client) => ({
          // A fixed session signs on a backend, where no passkey of the user signs.
          ...(session
            ? {}
            : {
                /**
                 * Viem's `accessKey.revokeSync`. Once a successful receipt shows that the owner
                 * revoked an access key that the instance's session holds, the session keeps it
                 * without its private key, so the store holds no material that signs nothing. That
                 * write waits for the session's lock, and the call returns without waiting for it.
                 * `accessKey.revoke` returns only a transaction hash, which proves no revocation,
                 * so it keeps the session as it is.
                 */
                accessKey: {
                  ...client.accessKey,
                  revokeSync: Object.assign(
                    async (
                      parameters: Parameters<
                        typeof client.accessKey.revokeSync
                      >[0],
                    ) => {
                      // `??` would read `account: null` as the client's account.
                      const account =
                        parameters.account === undefined
                          ? client.account
                          : parameters.account
                      // The address of the live session's account is read before the send, since a
                      // sign-out during the receipt's wait makes the read throw.
                      // A JSON-RPC account's wallet picks the chain at the send, so only a local
                      // account's revocation names the chain of the session's access key.
                      const address = (() => {
                        if (account === null || typeof account === 'string')
                          return undefined
                        if (account.type === 'json-rpc') return undefined
                        try {
                          return account.address
                        } catch {
                          return undefined
                        }
                      })()
                      // The request is read before the send, so a change to it during the wait drops
                      // no other access key.
                      const { accessKey } = parameters
                      const accessKeyAddress =
                        typeof accessKey === 'string'
                          ? accessKey
                          : accessKey.accessKeyAddress
                      // The send takes a copy of the caller's chain, so a change to the caller's
                      // object during the wait moves neither the send nor the cleanup to another
                      // chain.
                      const chain =
                        parameters.chain === null
                          ? null
                          : parameters.chain
                            ? { ...parameters.chain }
                            : client.chain
                      const chainId = chain === null ? undefined : chain.id
                      const result = await client.accessKey.revokeSync(
                        parameters.chain
                          ? ({ ...parameters, chain } as typeof parameters)
                          : parameters,
                      )
                      // With `chain: null`, `account: null`, or a JSON-RPC account, the wallet picks
                      // the chain or the account at the send, so the session stays as it is.
                      if (
                        chainId !== undefined &&
                        address !== undefined &&
                        result.receipt.status === 'success'
                      )
                        // The write waits for the session's lock, so the call returns first. A
                        // caller that holds the lock, such as a refresh's `before`, then never waits
                        // for itself. The revocation landed, so a failed write of the session returns
                        // the receipt still. The material that stays signs nothing on the chain.
                        void drop({
                          accessKey: accessKeyAddress,
                          account: address,
                          chainId,
                        }).catch(() => undefined)
                      return result
                    },
                    client.accessKey.revokeSync,
                  ),
                },
                /**
                 * Viem's `sendTransaction` and `sendTransactionSync`, where the user's passkey
                 * approves a coordinated transaction of a configurable account (TIP-1107) that
                 * names no `owner`: an approval by `hash` alone, or a transaction of an account
                 * that holds no local owner, such as `Account.fromConfig(address)`. The passkey
                 * owner of the session's Tempo Account that the account's configuration names
                 * signs. Coordination needs the plugin's `relay`. Every other call
                 * is Viem's own, unchanged.
                 *
                 * @throws {OwnerRequiredError} When no passkey of the user owns the account.
                 *
                 * @example
                 * ```ts
                 * import { Account } from 'viem/tempo'
                 * import { accounts } from './tempo.config'
                 *
                 * const account = Account.fromConfig(multisig)
                 * const pending = await accounts.viem.sendTransactionSync({ account, calls })
                 * await accounts.viem.sendTransactionSync({ hash: pending.transactionHash })
                 * ```
                 */
                sendTransaction: ((parameters: Coordinated) =>
                  coordinated(parameters)
                    ? approve(parameters).then((approval) =>
                        client.sendTransaction(approval as never),
                      )
                    : client.sendTransaction(
                        parameters as never,
                      )) as typeof client.sendTransaction,
                /**
                 * Viem's `sendTransactionSync`, where the user's passkey approves a coordinated
                 * transaction of a configurable account that names no `owner`, as
                 * `sendTransaction` does. The receipt's status is `pending` until the owners reach the threshold.
                 *
                 * @throws {OwnerRequiredError} When no passkey of the user owns the account.
                 */
                sendTransactionSync: ((parameters: Coordinated) =>
                  coordinated(parameters)
                    ? approve(parameters).then((approval) =>
                        client.sendTransactionSync(approval as never),
                      )
                    : client.sendTransactionSync(
                        parameters as never,
                      )) as typeof client.sendTransactionSync,
              }),
          ...(page && !session
            ? {
                token: {
                  // Each action keeps Viem's helpers, such as `transfer.estimateGas`.
                  transfer: Object.assign(
                    (parameters: Token.transfer.Parameters) =>
                      remote(parameters)
                        ? Token.transfer(client as never, {
                            account: payer,
                            config,
                            parameters,
                          })
                        : client.token.transfer(parameters as never),
                    client.token.transfer,
                  ),
                  transferSync: Object.assign(
                    (parameters: Token.transfer.Parameters) =>
                      remote(parameters)
                        ? Token.transferSync(client as never, {
                            account: payer,
                            config,
                            parameters,
                          })
                        : client.token.transferSync(parameters as never),
                    client.token.transferSync,
                  ),
                },
              }
            : {}),
        })) as viem.Client
        // Outside a page, Viem wraps the refusal of `refuse` or `expiring` in its own error, so each
        // transaction rejects with the instance's error among its causes, which the wrap surfaces.
        if (!retries && !page)
          return retry.wrap(extended, {
            enabled: () => false,
            fix: () => Promise.resolve(),
            // A prepared request that an app sends holds the account that its preparation bound.
            follows: (account) => isBound(account) || isPinned(account),
            signal: undefined,
            skip: internal,
            snapshot: () => undefined,
            surface,
            transport: undefined,
          })
        if (!retries) return extended
        return retry.wrap(extended, {
          enabled: (kind) => retries[kind] !== false,
          // A prepared request that an app sends holds the account that its preparation bound.
          follows: (account) => isBound(account) || isPinned(account),
          fix: (failure, error, parameters, state) =>
            fix_joined(failure, {
              address: extended.account.address,
              chainId,
              error,
              feeToken: Retry.feeToken({ chain: extended.chain }),
              parameters,
              // A client's own `transport` sends past the relay route.
              relayed: !transport && !!relayOf(chainId),
              renews,
              signal: retries.signal,
              state: state as Session.Any | undefined,
              transport: reads,
            }),
          reason: options.reason,
          signal: retries.signal,
          skip: internal,
          snapshot: () => context.session.get(),
          surface: page ? undefined : surface,
          // The client sends through `reads`, so each retry reads the transactions of this client.
          transport: reads,
        })
      }

      /** Returns the client with `overrides`, from the cache when they name at most a chain. */
      function get(overrides: viem.Overrides = {}) {
        if (Object.keys(overrides).some((key) => key !== 'chainId'))
          return create(overrides)
        const chainId = overrides.chainId ?? config.chainId
        let client = clients.get(chainId)
        if (!client) clients.set(chainId, (client = create({ chainId })))
        return client
      }

      // A ranked fallback starts a poller at each construction. Share the underlying transport per
      // chain, but keep each payment's retry bookkeeping on its own client.
      const payers = new Map<number, ReturnType<Transport>>()
      // The retry of a payment of `pay` with the session's access key. On a page, a low balance shows
      // the deposit page, and the access key sends again. The payment page takes each other refusal,
      // so no other screen of a retry shows. Outside a page, no payment page exists, so with the
      // `device` plugin a spent limit retries through its grant.
      const payerRetry = page
        ? { accessKey: false, limit: false }
        : { balance: false }

      /**
       * Returns the rejection of a transaction that an abort of `signal` ended before its send. Viem
       * reads no answer of the node in it, as it can in the signal's reason, which can be any value.
       */
      function paymentAbort(signal: AbortSignal) {
        const error = new PaymentAbortError({ reason: Signal.aborted(signal) })
        // A fill that rejects with it ends the preparation, so Viem reads no nonce or fees after it.
        refusals.add(error)
        return error
      }

      /**
       * Sends the `transfer` of `options`, the transfer of `payment` that `Token.payable` returned, with the access
       * key of the payment's fixed session, else of the instance's session, and returns the
       * transaction's hash. On a page, a low balance of the instance's session opens the deposit
       * page, unless the plugin's `retry` turns off `balance`, and the access key sends again once
       * the deposit arrives. A close of the deposit page rejects with {@link RetryClosedError}. On
       * a page, a refusal of the node that the payment page resolves returns `undefined`: a low
       * balance after the retry, a spent limit, an access key that the chain does not hold, or a
       * call outside the access key's scopes. Outside a page, with the `device` plugin, a spent limit
       * retries through a device grant first. Outside a page, such a refusal rejects with
       * `Actions.account.PageRequiredError`, whose cause is the refusal, except a low balance, which
       * rejects as it is, and a revoked access key, which rejects with
       * `Accounts.AccessKeyRequiredError`, whose cause is the refusal. A transfer that the chain reverts since its fee spent the rest of the
       * limit counts as a spent limit, once one read of the limit confirms it. One that the chain
       * reverts for a low balance rejects with Viem's `TokenInsufficientBalanceError`. With `raises`,
       * outside a page, a transfer above the limit retries through the client's retry once, such as a device grant.
       * Any other failure rejects, since the node may have taken the transaction.
       */
      async function send(
        payment: Payment,
        options: {
          /**
           * The account that a retry pinned, which sends the transfer in place of the client's.
           * Absent, the client's account sends it.
           */
          account?: LocalAccount | undefined
          /**
           * Whether the transfer sends once again after a retry, so the client retries no refusal,
           * which rejects as it is. Defaults to `false`.
           */
          again?: boolean | undefined
          /**
           * Whether a spent limit retries through the client's retry, such as a device grant, and
           * the transfer sends once again. Defaults to `false`.
           */
          raises?: boolean | undefined
          /**
           * Whether a fee payer must sign the fill before the transfer sends. On a page, a fill that
           * none signs returns `undefined`. Defaults to `false`.
           */
          sponsored?: boolean | undefined
          /** The transfer of `payment` that `Token.payable` returned. */
          transfer: Token.payable.ReturnType
        },
      ): Promise<{ transaction: `0x${string}` } | undefined> {
        const { account, again, raises, sponsored, transfer } = options
        const { chainId, memo, session, signal, to } = payment
        if (signal?.aborted) throw Signal.aborted(signal)
        // The session that the transfer starts with, whose user and account send it.
        const started = context.session.get()
        // A client retries a refusal only while the node took no transaction of the client since the
        // send. So each payment sends through a client of its own, and the transaction of a
        // concurrent payment stops no retry. A transfer that sends again after a retry retries no
        // more, so a refusal holds no grant of its own.
        // Whether the node received the signed transfer. A fill starts the transfer again, which the
        // client does only after the node refused the send.
        let sent = false
        const client = (() => {
          const shared: Transport = (parameters) => {
            const cached = payers.get(chainId)
            if (cached) return cached
            const instance = own.transport(chainId)(parameters)
            payers.set(chainId, instance)
            return instance
          }
          const payer: Transport = (parameters) => {
            const instance = (
              session ? own.transport(chainId, { token: false }) : shared
            )(parameters)
            return {
              ...instance,
              request(args, options) {
                if (args.method === 'eth_fillTransaction') sent = false
                else if (sends.has(args.method)) sent = true
                return instance.request(args, options)
              },
            } as ReturnType<Transport>
          }
          // The abort of the payment ends its transaction until the send, whichever session signs.
          const abort = { payer, reason: paymentAbort, signal }
          if (session) return create({ chainId, session }, abort)
          if (again) return create({ chainId, retry: false }, abort)
          return create(
            {
              chainId,
              retry: signal ? { ...payerRetry, signal } : payerRetry,
            },
            abort,
          )
        })()

        try {
          if (sponsored) {
            // The fill shows whether a fee payer signs. One that none signs would spend the whole
            // limit and its fee, so the chain would revert the transfer and charge the fee.
            const call = Actions.token.transfer.call(client, {
              ...transfer,
              ...(memo ? { memo } : {}),
              to,
            })
            // `sendTransactionSync` appends the client's `dataSuffix` to the calldata of
            // `transferSync`, so this transfer appends it too.
            const suffix =
              typeof client.dataSuffix === 'string'
                ? client.dataSuffix
                : client.dataSuffix?.value
            const data = suffix
              ? concat([
                  call.data,
                  suffix.length % 2 ? `0x0${suffix.slice(2)}` : suffix,
                ])
              : call.data
            // On a page, the payment page takes a payment that the preparation refuses for a low
            // balance. A deposit and a second send would need another check of the fee payer.
            const prepared = await client.prepareTransactionRequest({
              calls: [{ ...call, data }],
            } as never)
            // A fill whose fee another token pays spends none of the transfer's limit on the fee.
            const { feeToken } = prepared as { feeToken?: unknown }
            const separate =
              typeof feeToken === 'string' &&
              Address.validate(feeToken) &&
              !Address.isEqual(feeToken, transfer.token)
            if (
              !separate &&
              !Retry.sponsored(prepared, {
                account: client.account.address,
                relayed: false,
              })
            ) {
              // On a page, the payment page takes a payment that no fee payer signs.
              if (page) return undefined
              const AccountActions = await import('../actions/account.js')
              throw new AccountActions.PageRequiredError({ payment: true })
            }
            // The preparation holds the nonce, the gas, the fees, and any fee payer's signature. Viem
            // fills again unless the chain's ID and the nonce are numbers, and the fill holds the nonce
            // as a `bigint`.
            const { nonce } = prepared as { nonce: bigint | number }
            const receipt = await client.sendTransactionSync({
              ...(prepared as object),
              chainId: client.chain.id,
              nonce: Number(nonce),
              throwOnReceiptRevert: true,
            } as never)
            return { transaction: receipt.transactionHash }
          }
          const { receipt } = await Actions.token.transferSync(client, {
            ...transfer,
            ...(account ? { account } : {}),
            ...(memo ? { memo } : {}),
            to,
          })
          return { transaction: receipt.transactionHash }
        } catch (error) {
          // Before the send, an abort ends the payment, so its reason replaces each other failure, such
          // as the node's refusal of the fill.
          if (signal?.aborted && !sent) throw Signal.aborted(signal)
          // The session after the failure, whose access key sent the transfer, such as one that the
          // client's own retry granted. A session of another user or account since the start sent
          // nothing, so the started session's access key names the limit, and no retry follows.
          const now = context.session.get()
          const live =
            started && holds(now, started, { chainId }) ? now : undefined
          const after = session ?? live ?? started
          // The retry's own error ends the payment, such as a close of the deposit page, a refusal or a
          // failure of its device grant, or the reason of an abort. Viem's error holds it among its
          // causes, and its own cause can be the node's refusal, which would otherwise show the
          // payment page. An abort after the send stays out of the causes, so a transfer that the
          // node may have taken rejects with its own error.
          const ended = (() => {
            const seen = new Set<unknown>()
            let current = error
            while (current instanceof Error && !seen.has(current)) {
              if (
                current instanceof PaymentAbortError ||
                current instanceof RequestError ||
                current instanceof RetryAccountError ||
                current instanceof RetryClosedError ||
                current instanceof SupersededError
              )
                return current
              seen.add(current)
              current = current.cause
            }
            return undefined
          })()
          if (ended instanceof PaymentAbortError) throw ended.reason
          if (ended) throw ended
          const resolvable =
            retry.classify(error) !== undefined ||
            retry.errorName(error) === 'CallNotAllowed'
          // The chain takes a transfer whose fee spends the rest of its limit, and reverts it. Only
          // a reverted receipt reads the limit and the balance that are left, which tell a spent
          // limit and a low balance from another revert.
          const shortage = resolvable
            ? undefined
            : await reverted_shortage(error, {
                chainId,
                client,
                memo,
                // The session can hold another access key than the one that signed, such as after a
                // new sign-in during the send. The payment's own session keeps its access key.
                sessions: session ? [session] : [after, started],
                signer: (hash) =>
                  hash ? signers.get(hash.toLowerCase()) : undefined,
                to,
                transfer,
              })
          const limited = shortage === 'limit'
          if (!resolvable && !limited) throw shortage ?? error
          if (page) return undefined
          // The node's estimate holds a transfer whose fee the limit lacks. After the first
          // transaction of the access key, no retry of the client sees a refusal. Outside a page, a
          // client that raises a limit, as with the `device` plugin, retries the reverted transfer
          // once, such as an amount of the whole limit.
          // Tempo ID grants no access key of a local session, so its spent limit takes the error below.
          // An access key that the client's own retry granted during the send spent its one retry of
          // the limit, so its spent limit takes the error below too.
          const spent = live
            ? accessKeyOn(live, { chainId })?.keyAuthorization.keyId
            : undefined
          const granted =
            spent !== undefined &&
            spent !== accessKeyOn(started, { chainId })?.keyAuthorization.keyId
          if (
            limited &&
            raises &&
            !session &&
            !granted &&
            live &&
            Session.tempoId(live)
          ) {
            // The read of the reverted receipt confirmed the spent limit, so the retry reads it no more.
            // The payment's signal, else the plugin's `retry.signal`, ends the grant, as it ends
            // the client's own retry.
            const retries = kinds(
              resolve(chainId).retry ?? true,
              signal ? { ...payerRetry, signal } : payerRetry,
            )
            const retrySignal = retries === false ? signal : retries.signal
            // A retry that rejects with the error itself fixes nothing, so the error below takes it.
            const fixed = await fix_joined(
              { kind: 'limit', spent },
              {
                address: client.account.address,
                chainId,
                error,
                feeToken: feeTokenOf(chainId),
                // The reverted receipt's fee spent the limit of the transfer's token, so that token
                // pays the fees, and no read that can fail decides the fee allowance.
                paying: Promise.resolve(true),
                // The transfer names the spend, which raises the limit by the fee allowance.
                parameters: Actions.token.transfer.call(client, {
                  ...transfer,
                  ...(memo ? { memo } : {}),
                  to,
                }),
                relayed: false,
                signal: retrySignal,
                state: started,
                transport: own.transport(chainId, { token: true }),
              },
            ).then(
              (held) => ({ held }),
              (reason: unknown) => {
                if (reason === error) return undefined
                throw reason
              },
            )
            if (fixed) {
              const { held } = fixed
              const release = typeof held === 'function' ? held : held?.release
              // The resend uses the account that the retry pinned, which rejects a change of the
              // session's user or account since the grant.
              const pinned =
                typeof held === 'function' ? undefined : held?.account
              try {
                if (retrySignal?.aborted) throw Signal.aborted(retrySignal)
                return await send(payment, {
                  account: pinned as LocalAccount | undefined,
                  again: true,
                  transfer,
                })
              } finally {
                release?.()
              }
            }
          }
          // Outside a page, only the node's refusal of the access key, its limit, or its scopes takes
          // the error of a payment above the access key's known limits, since a sign-in for another
          // access key fixes it. A low balance, and the instance's own errors, reject as they are.
          const name = retry.errorName(error)
          const kind = retry.classify(error)?.kind
          // An access key that the chain holds revoked or expired, or does not hold, sends no payment
          // of any amount, such as after a revocation on Tempo ID's connections page, or on a device
          // whose clock is behind the chain's. So the error names the access key, not a limit.
          if (name !== undefined && kind === 'accessKey')
            throw new AccessKeyRequiredError({ cause: error })
          const signIn =
            limited ||
            (name !== undefined &&
              (name === 'CallNotAllowed' ||
                kind === 'accessKey' ||
                kind === 'limit'))
          if (!signIn) throw error
          const AccountActions = await import('../actions/account.js')
          throw new AccountActions.PageRequiredError({
            cause: error,
            payment: true,
            // A refused call needs another scope, not a higher limit.
            scopes: name !== 'CallNotAllowed',
          })
        }
      }

      // The check is synchronous, so a payment that no access key sends opens the payment page
      // within the gesture.
      senders.set(config, (payment) => {
        const feeToken = feeTokenOf(payment.chainId)
        // Outside a page, a client whose retry takes a spent limit, as with the `device` plugin,
        // raises the limit for an amount above it. A fixed session never retries.
        const retries = page
          ? false
          : kinds(resolve(payment.chainId).retry ?? true, payerRetry)
        const session = payment.session ?? context.session.get()
        const relayed = !!relayOf(payment.chainId)
        const accessKey = accessKeyOn(session, { chainId: payment.chainId })
        const options = {
          ...payment,
          changed: accessKey && registrations.get(markName(accessKey)),
          // Outside a page, no payment page takes the payment, so the access key sends any amount
          // below the whole limit, and the chain decides. An amount of the whole limit leaves no
          // fee, so the chain would revert its transfer and charge the fee.
          fee: page ? ('estimate' as const) : ('any' as const),
          feeToken,
          raises:
            !payment.session && retries !== false && retries.limit !== false,
          relayed,
        }
        const transfer = Token.payable(session, options)
        // Outside a page, a `transport` can sponsor the fee, such as a sponsor relay, so the access
        // key sends up to the whole limit. Only a fill that a fee payer signs shows the sponsor, so
        // an amount that leaves the limit no fee sends only after such a fill. Through the chain's
        // own RPC, the fee spends the limit, and the payment sends nothing.
        const sponsors =
          !transfer &&
          !relayed &&
          !page &&
          resolve(payment.chainId).transport !== undefined
            ? Token.payable(session, { ...options, relayed: true })
            : undefined
        if (!chainOf(payment.chainId)) return undefined
        // The relay route can refuse to pay the fee, such as above the limit of its `authorize`, and
        // the sender then pays it. An amount that leaves the limit less than its fee allowance, 0.1
        // on a page, thus sends only after a fill that a fee payer signs. With `raises`, the retry
        // of the reverted transfer raises the limit, which it does only for a session of Tempo ID.
        const held = context.session.get()
        const raised = options.raises && !!held && Session.tempoId(held)
        const sponsored =
          relayed &&
          !raised &&
          !Token.payable(session, {
            ...options,
            raises: false,
            relayed: false,
          })
        if (transfer)
          return send(payment, {
            raises: options.raises,
            sponsored,
            transfer,
          })
        if (sponsors)
          return send(payment, { sponsored: true, transfer: sponsors })
        return undefined
      })

      // A read of a member goes to the default client, built on first use. A call returns a client
      // with its overrides. The target is an arrow function, whose own keys are all configurable.
      const call = (overrides?: viem.Overrides) => get(overrides)
      return new Proxy(call, {
        apply: (_, __, args: [viem.Overrides?]) => get(args[0]),
        // The settings key returns the plugin's chains and transports, which the wagmi plugin reads.
        // No client holds the key, so it shadows no member.
        get(_, key) {
          if (key === ViemSettings.settings) return own
          if (key === ViemSettings.attach) return attachInstance
          return Reflect.get(get(), key)
        },
        getOwnPropertyDescriptor(_, key) {
          const descriptor = Reflect.getOwnPropertyDescriptor(get(), key)
          return descriptor && { ...descriptor, configurable: true }
        },
        has: (_, key) => Reflect.has(get(), key),
        ownKeys: () => Reflect.ownKeys(get()),
      }) as unknown as viem.Namespace
    },
    // The default client's actions, also on the instance itself. They read the default client,
    // whose account follows the session, so `accounts.token.transferSync()` sends as
    // `accounts.viem.token.transferSync()` does.
    extend: (instance: Accounts.Accounts) => {
      // A restored or new session reads its access key's mark before its first transaction.
      attachInstance(instance)
      const namespace = (
        instance as unknown as {
          viem: viem.Namespace & { [ViemSettings.settings]: viem.Settings }
        }
      ).viem
      // A client on the first chain names the actions, since the instance's chain may be one that
      // only a call's overrides reach. Each member reads the default client at its use. The sample
      // sends no request, so its transport needs no URL, and a chain without one still builds.
      const sample = build(
        {
          account: Signer.live(() => undefined),
          chain: namespace[ViemSettings.settings].chains[0],
          transport: custom({ request: () => Promise.resolve(undefined) }),
        },
        {
          verifier: () =>
            import('../AccessToken.js').then((module) =>
              module.create(instance.config),
            ),
        },
      )
      const members = {}
      for (const key of Object.keys(sample)) {
        if (internal.has(key) || shadowed.has(key)) continue
        // Each instance has hundreds of actions, and a server can create an instance for each
        // request, so the first read of a member builds it.
        let member: { value: unknown } | undefined
        Object.defineProperty(members, key, {
          enumerable: true,
          get: () => {
            // The read builds the default client, so a chain that it cannot build throws at the read.
            void namespace[key as keyof viem.Client]
            member ??= {
              value: deferred(sample[key as keyof viem.Client], {
                path: [key],
                resolve: () => namespace,
              }),
            }
            return member.value
          },
        })
      }
      return members as viem.Actions
    },
    hooks: {
      pay: (context, payment) => senders.get(context.config)?.(payment),
    },
    id: 'viem',
  })
  // The options stay on the plugin, so the wagmi connector rebuilds it over the config's chains.
  return Object.assign(plugin, {
    [ViemSettings.pay]: plugin.hooks?.pay,
    [ViemSettings.pluginOptions]: options,
  })
}

export declare namespace viem {
  type Options = Omit<
    NonNullable<Parameters<typeof createClient>[0]>,
    'account' | 'chain' | 'testnet' | 'transport'
  > & {
    /**
     * The options of the verifier of the app's access tokens, which `verifyHash`, `verifyMessage`,
     * and `verifyTypedData` read `accessToken` with, as the `tokens` plugin takes them without
     * `url`. Set `issuer` for a backend that reaches Tempo ID at an internal `url`, and `clientIds`
     * for one that accepts the tokens of several apps. Defaults to the instance's issuer and client
     * ID.
     */
    accessTokens?: AccessToken.create.Options | undefined
    /**
     * The chain of the options' chain ID, such as one with a `feeToken` or another RPC URL. A chain of
     * another ID does not apply, so the object form names one chain. A chain ID that is not Tempo's
     * needs a `chain`, or a read of its client throws. Defaults to Tempo's chain of the ID:
     * mainnet, testnet, devnet, or a local node.
     */
    chain?: Chain | undefined
    /**
     * Which refused transactions of the session's access key retry: `false` for none, or
     * an object that turns off each kind with `false`, while the other kinds stay on. A retry first
     * shows Tempo ID's screen that fixes the failure, then sends the same transaction again, with
     * no other action from the app. Defaults to `true`, every kind. The `mpp` plugin's payments
     * retry with the same screens, and take this `retry` as their default.
     *
     * A retry runs only when the node refused the transaction before it took it, from
     * `eth_fillTransaction`, `eth_estimateGas`, or `eth_sendRawTransaction`. A transaction that
     * reverted on the chain, or a request that did not reach the node, rejects with its error, so a
     * retry never sends one transaction twice. Each kind retries once for each call, and a second
     * failure of the kind rejects with its error. Concurrent failures that one screen resolves
     * share it: a deposit of one token on one chain, or one sign-in on one chain. Other errors,
     * such as `CallNotAllowed`, reject with Viem's `TempoExecutionError`.
     *
     * A retry sends the whole call again. So an action that sends several transactions, such as
     * `accounts.earn.configureExitSafePolicy()`, retries only before the node takes its first one.
     * A refusal after that rejects with its error, and the transactions that settled stay. A
     * refusal of a call also rejects with its error if the node took a transaction of another
     * call of the same client since the call started. A refusal first waits for each transaction
     * that the client sent, and that has no answer yet. A transaction of another client changes
     * nothing, such as one of another chain, a payment of `accounts.pay`, or an `mpp` payment.
     *
     * A retry covers only the actions that send a transaction from the client's account. Actions
     * that send nothing reject as they are, such as `estimateGas`, `fillTransaction`,
     * `prepareTransactionRequest`, `simulateContract`, and an action's own `estimateGas` or
     * `simulate`. So do calls that name an `account` other than the client's own, such as the
     * account's root key. A retry covers the client's own actions, also on a client that `extend`
     * returns, such as `accounts.token.transferSync()`. It also covers Viem's standalone actions
     * that send through the client's `sendTransaction` or `sendTransactionSync` member with its own
     * account, such as `Actions.token.transferSync(accounts.viem, …)`, and wagmi's actions. Viem's
     * standalone `sendTransaction` and `sendTransactionSync` send without the member, so they do
     * not retry. A fixed `session` never retries.
     *
     * Outside a page, only an instance with the `device` plugin, such as a CLI's, retries, and only
     * `balance` and `limit`. In place of a screen, the retry starts a device grant for a new access
     * key through `device.request`, and the plugin's `onCode` shows its code. Without `onCode`, the
     * transaction rejects with its own error. Elsewhere, a client outside a page never retries. A
     * user who denies the code closes the retry. After a deposit grant, the transaction waits up to
     * 10 minutes for the deposit, and sends only if the session still holds the same user and Tempo
     * Account.
     *
     * Each screen shows without a click: the deposit page at `/embed/deposit`, and the sign-in at
     * `/embed`. Where only a popup can show it, a dialog offers **Continue**, whose click opens the
     * popup. Such cases are Buy MACH for a hint of `MACH` on Tempo mainnet on iOS and iPadOS, and
     * the sign-in and the deposit page of an app that is neither first-party nor verified in a
     * browser without IntersectionObserver v2.
     *
     * If the session's access key on the client's chain expired, the retry first authorizes the
     * browser's Tempo ID session for the new access key, as `accounts.authorize` does, and shows no
     * screen. If that authorization fails, such as for a third-party app, a passkey that must sign,
     * or no Tempo ID session of the same user, the sign-in shows. An instance with `resource`, or a
     * session whose sign-in named a resource, shows the sign-in, since the authorization requests no
     * resource. The sign-in requests the resources and the API scopes of the session's access token
     * again.
     *
     * The new access key keeps the old one's expiry while it is more than 11 minutes ahead: the
     * longest wait of a device code, and a minute to send. Outside a page, a retry that waits for a
     * deposit after the approval needs 21 minutes. Tempo ID refuses an approval after the requested
     * expiry. An access key that expires sooner counts as expired. An expired access key's replacement takes
     * the expiry of the instance's `accessKey`. Without it, the replacement
     * takes the expired access key's lifetime, counted from the retry's request, as
     * `accounts.authorize` renews it, so it lives no longer than the first. A shorter lifetime
     * than those 11 or 21 minutes counts as them, so the transaction sends before the expiry. An access key without
     * a lifetime, such as one that never expires, takes the expiry that Tempo ID fills. A sign-in
     * that returns another user or Tempo Account sets no session, and the call rejects with
     * {@link RetryAccountError}.
     */
    retry?: RetryOptions | undefined
    /**
     * The URL of the app's relay route, such as `/api/relay`, which the `relay` plugin serves, or
     * an object with the URL and `credentials`. The chain's transport then sends each fill, and
     * each raw transaction without its fee payer's signature, to the route, and every other request
     * over `transport`. So the relay's fee payer pays the fees of each transaction. Each request
     * to a route at the app's origin carries the access token of the instance's session, which
     * `session.accessToken` returns, so the route can verify its caller. The object form's
     * `credentials` changes which routes receive it. A request whose URL holds its own credentials,
     * and a fixed `session`'s client, send none. Without a token, such as while signed out or after
     * a failed refresh, a request carries none. If the route refuses the token with a 401 whose
     * `WWW-Authenticate` names `invalid_token`, the tokens refresh once and the request goes
     * again, as `session.fetch` sends it. At another origin, the page reads the refusal from the route's
     * JSON-RPC body, also without `WWW-Authenticate` in `Access-Control-Expose-Headers`. In the object form
     * of the plugin, it applies to the
     * same chain as `transport`, and other chains pay their own fees. A call's `transport` override
     * sends without it. Absent, each transaction pays its own fees, unless `transport` sponsors
     * them.
     */
    relay?: string | Relay | undefined
    /**
     * Whether other processes on the instance's `store` send transactions with the session's
     * access key at once, such as replicas of a server on `Store.postgres`. Outside a page, each
     * transaction of the access key that attaches no key authorization then takes an expiring nonce,
     * so concurrent transactions of two processes do not collide. Expiring nonces put no order on
     * transactions, so a transaction that depends on an earlier one waits for that one's receipt. A
     * transaction with an `owner`, a later `validAfter`, or a `validBefore` past 300 seconds keeps
     * the protocol nonce, and a prepared request expires 270 seconds after its preparation. A page
     * ignores it. On a `Store.file`, the transactions of several processes land one after another
     * without it. Defaults to `false`.
     */
    shared?: boolean | undefined
    /**
     * The transport of the chain's clients. In the object form, it applies to the options' `chain`,
     * or to the instance's configured `chain` without one, which `accounts.switchChain` never
     * moves, and other chains use `http()`. A function of the plugin returns a transport for each
     * chain. A transport to a sponsor relay, such as the Tempo API's `/rpc/relay`, lets the relay's
     * fee payer pay for each transaction, as the fee sponsorship guide describes under "Sponsor
     * from a backend". Defaults to `http()`, the chain's own RPC.
     */
    transport?: Transport | undefined
  }

  /**
   * Which refused transactions retry: `true` for every kind, `false` for none, or an object whose
   * kinds default to `true`.
   */
  type RetryOptions =
    | boolean
    | {
        /**
         * An access key that the chain does not hold, expired, or revoked, signs in for a new one
         * with the same limits and scopes: the node's `ExpiryInPast`, `KeyNotFound`, `KeyExpired`,
         * and `KeyAlreadyRevoked`. The embedded sign-in shows. An expired access key renews with no
         * screen first, unless only a passkey can sign the new one.
         *
         * A session with an access key on another chain, such as after `accounts.switchChain`,
         * signs no transaction on a chain without one. The account rejects with
         * `Accounts.AccessKeyRequiredError` before any send, so the embedded sign-in requests an
         * access key on the client's chain, and the call then sends once. The request takes the
         * instance's `accessKey`, whose token symbols resolve on that chain. Without one, it takes
         * the limits, scopes, and lifetime of the session's access key on another chain, by token
         * address. The session keeps its access keys on the other chains. A session whose access
         * key on the client's chain signs nothing here, such as another app's access key by its
         * public key, rejects with the error and requests none.
         */
        accessKey?: boolean | undefined
        /**
         * A balance below the transaction's need opens the deposit page: the node's
         * `InsufficientBalance` and `InsufficientFeeTokenBalance`. The page shows in a frame, with
         * the amount and token that the error names, and the transaction retries on `received`.
         *
         * Outside a page, the device grant carries a funding hint: the balance plus the amount that
         * the error names, read in one round. After the approval, Tempo ID's device page opens the
         * deposit page. The retry then reads the balance every 2 seconds, and the transaction
         * retries once it holds the hint. After 10 minutes without it, the call rejects with
         * {@link RetryClosedError}. A refusal without an amount and token, such as one of the fee
         * token, rejects with its error.
         */
        balance?: boolean | undefined
        /**
         * A spent limit of the access key signs in for a new access key with the same limits and
         * scopes, in the embedded sign-in: the node's `SpendingLimitExceeded`. Outside a page, a
         * device grant requests the new access key.
         *
         * A new access key with the same limits sends no more than a whole limit. So before the
         * sign-in, the retry compares the refused amount with its token's whole limit. It takes the
         * amount and token of Viem's `AccessKeySpendingLimitExceededError`, or, without that error,
         * the TIP-20 `transfer` or `transferWithMemo` of a transaction request of one call, such as
         * one that `transferSync` of `wagmi/tempo` sends, or the sum of a batch whose every call is
         * such a transfer of one token, or else the call's own `amount` and `token`, such as those of
         * `token.transferSync`. For an amount above the whole limit that
         * Viem's error or such a transfer names, the new access key's limit of the token is the old
         * limit plus the amount, so the old limit still pays the fees. For a named amount
         * of a `USD` token within 0.1 of the whole limit, which the fees can take, the new limit is
         * the old limit plus 0.1, unless `relay` pays the fees of a client without its own
         * `transport`. Only such a spend reads the token's currency, in one round. A transfer that
         * joins the sign-in of another transfer, whose new limit is below its amount, signs in
         * again from the new access key. Tempo ID can refuse that limit, such as with
         * `limit_exceeds_maximum`. A call's own amount above the whole limit, such as that of a
         * mint, can be no spend of the limit, so the call rejects with its error, without a screen.
         *
         * If the first transaction transfers the whole limit of the token that pays its fee, the client
         * rejects it with `SpendingLimitExceeded` before the send. Otherwise the chain would take
         * the fee, revert the transfer, and keep the fee.
         *
         * After the first transaction, the chain holds the limit. An update can raise that limit,
         * so the client sends the transfer.
         *
         * Another process on the store, such as a second run of a CLI on `Store.file`, sends no
         * message of its sign-in. The retry thus reads the store before the screen. If the store
         * holds a new access key of the same user and account whose limit holds the amount, the
         * transaction sends again with no screen. If the store holds no session, the transaction
         * rejects with `Accounts.SignedOutError`.
         *
         * For a refusal of the fee payment, or without an amount and token, the retry reads the
         * chain in one round. A transaction that the access key spent none of its limits for then
         * rejects with its error, without a screen.
         */
        limit?: boolean | undefined
        /**
         * Rejects the call with the signal's reason, and the call stops its own wait on the screen.
         * The screen closes once no call waits on it, so a screen that another call shares stays
         * open.
         */
        signal?: AbortSignal | undefined
      }

  /** Returns the options of the chain of `chainId`. */
  type Resolver = (chainId: number) => Options

  /**
   * The overrides of a client, for one call: the options of `createClient` from `viem/tempo` but
   * `account`, `chain`, and `testnet`, such as `transport`, and these.
   */
  type Overrides = Omit<
    NonNullable<Parameters<typeof createClient>[0]>,
    'account' | 'chain' | 'testnet'
  > & {
    /**
     * The chain ID: a Tempo chain, or one whose options name its `chain`. Defaults to the instance's
     * `chainId`. The session's access key authorizes one chain. On another chain, the client's
     * account keeps the address of the access key's account, `session.accessKey.account`, and a
     * transaction throws `Accounts.AccessKeyRequiredError`.
     *
     * Configurable accounts (TIP-1107) are enabled per chain, and they change the account's
     * address:
     *
     * - On a chain with configurable accounts, the Tempo Account is a contract account that its
     *   owners control. Its address derives from its configuration of owners.
     * - On a chain without configurable accounts, the Tempo Account is the owner key itself, at the
     *   owner key's own address.
     *
     * So `session.accessKey.account` is the account's address on another chain only when both
     * chains have configurable accounts, or neither does.
     */
    chainId?: number | undefined
    /**
     * Which refused transactions of the client retry, for one call. A boolean replaces the plugin's
     * `retry`. An object turns on or off the kinds that it names, over the plugin's, and keeps the
     * plugin's other kinds. Defaults to the plugin's `retry`.
     */
    retry?: RetryOptions | undefined
    /**
     * A fixed session, such as one that `accounts.backend.get` returns, or an API's connection from
     * `accounts.connections.connect`, whose access key signs. On a server, it takes the place of
     * the default client, which follows the instance's own session. A client of a session without
     * an access key throws `Accounts.AccessKeyRequiredError`. Outside a page, a transaction of its
     * expired access key rejects before the node receives it, with `Accounts.SignedOutError`, or
     * `Accounts.AccessKeyRequiredError` while an access key of the session on another chain lives.
     * The node receives no fill, estimate, or signed transaction of that access key. A client of a
     * fixed session must not outlive its request, since its account signs with that one user's
     * access key.
     */
    session?: Pick<Session.Any, 'accessKey' | 'account'> | undefined
  }

  /** A client of the plugin, with its account and its chain. */
  type Client = ReturnType<typeof build>

  /**
   * The default client's actions and action groups, which the instance also holds, without the
   * client's account, chain, transport, and other settings.
   */
  type Actions = Omit<Client, Internal | Shadowed>

  /**
   * The actions of a client that the instance's own members replace: `switchChain` selects the
   * instance's chain, in place of a request to a wallet.
   */
  type Shadowed = 'switchChain'

  /** The members of a client that are its settings, not its actions. */
  type Internal =
    | 'account'
    | 'batch'
    | 'cacheTime'
    | 'ccipRead'
    | 'chain'
    | 'dataSuffix'
    | 'extend'
    | 'key'
    | 'name'
    | 'pollingInterval'
    | 'request'
    | 'scope'
    | 'tokens'
    | 'transport'
    | 'type'
    | 'uid'

  /** The app's relay route, with the routes that receive the instance's access token. */
  type Relay = {
    /**
     * Which relay routes receive the access token of the instance's session: `same-origin`, a route
     * at one of the app's origins, `include`, any route, or `omit`, none. The app's origins are the
     * page's, and those of `redirectUri` and of a `clientId` that is a URL. `include` serves the
     * app's API on another origin, or the server of a mobile app or CLI. Defaults to `same-origin`.
     */
    credentials?: 'include' | 'omit' | 'same-origin' | undefined
    /** The URL of the app's relay route, such as `https://api.example.com/relay`. */
    url: string
  }

  /** The chains and transports of the plugin, which `accounts.viem[settings]` returns. */
  type Settings = {
    /**
     * Returns the chain of `chainId`: its options' `chain`, or Tempo's chain of that ID. Absent when
     * neither holds the ID.
     */
    chain: (chainId: number) => Chain | undefined
    /** Tempo's chains, with the instance's chain first when it is another, each from its options. */
    chains: readonly [Chain, ...Chain[]]
    /**
     * The access keys that the chain registered, which the clients and the `mpp` plugin's payers
     * share, and which the instance's store keeps across runs.
     */
    registrations: Registrations
    /**
     * The retry of the plugin's clients, which the `mpp` plugin's payers share, so a failed payment
     * and a failed transaction show one screen.
     */
    retry: Retries
    /**
     * Returns the transport of the chain of `chainId` without its relay route, or `http()` when its
     * options hold none. The `relay` plugin relays to it, so its route never sends to itself.
     */
    rpc: (chainId: number) => Transport
    /**
     * Returns the transport of the chain of `chainId`, with its relay route, or `http()` when its
     * options hold none. With `token: false`, the relay route receives no access token of the
     * instance's session. Defaults to `true`.
     */
    transport: (
      chainId: number,
      options?: {
        /** Whether the relay route receives the instance's access token. Defaults to `true`. */
        token?: boolean | undefined
      },
    ) => Transport
  }

  /** The retry of the plugin's clients, as {@link Settings} shares it. */
  type Retries = {
    /**
     * Returns the failure of `error`, or `undefined` for an error that no retry handles, or one
     * that the node may have taken a transaction for.
     */
    classify: (error: unknown) => Retry.Failure | undefined
    /**
     * Returns the name of the node's error of a refused send, such as `KeyAlreadyRevoked`, or
     * `undefined` for an error that carries no mark of the transport.
     */
    errorName: (error: unknown) => string | undefined
    /**
     * Shows the screen that resolves `failure`, and resolves once the payment can send again, with
     * the end of the hold of that send: the deposit page for a balance, and a sign-in for a new
     * access key for an access key or its limit. Joins the screen of another failure that it
     * resolves too. Rejects with {@link RetryClosedError} when the user closes it.
     */
    fix: (
      failure: Retry.Failure,
      options: {
        /** The Tempo Account that a deposit funds. */
        address: `0x${string}`
        /** The chain of the payment. */
        chainId: number
        /** The error of the failure, which a rejection throws or names as its cause. */
        error: unknown
        /** Closes the screen, and rejects with the signal's reason. */
        signal: AbortSignal | undefined
        /** The session that the payment started with. */
        state: Session.Any | undefined
      },
    ) => Promise<Retry.Held | undefined>
    /**
     * Returns the kinds of failure that retry on the chain of `chainId`: its options' `retry`, with
     * `call` over it. Returns `false` for none, and outside a page without the `device` plugin.
     */
    kinds: (
      chainId: number,
      call?: RetryOptions,
    ) => false | Exclude<RetryOptions, boolean>
    /**
     * Returns whether `accounts.pay` outside a page sends a refused payment again with an access key
     * that another process saved: whether the `retry` of the chain's options leaves `accessKey` on.
     */
    resends: (chainId: number) => boolean
    /** Returns `transport`, whose refusals of a send carry the mark that `classify` reads. */
    transport: (transport: Transport) => Transport
  }

  /** The access keys that the chain registered, as {@link Settings} shares them. */
  type Registrations = {
    /**
     * Records that the account's owner changed the access key of `key` on the chain. The chain then
     * holds the access key, so its next transaction attaches no key authorization, and
     * `accounts.pay` reads `options.limits` in place of the signed limits of the same tokens.
     * Ignores an access key that the session does not hold.
     */
    change: (
      key: KeyAuthorizationManager.Key,
      options: Registrations.change.Options,
    ) => void
    /**
     * Starts the store reads of the registrations of the access keys of `session`. The next fill of
     * each access key waits for its read.
     */
    hydrate: (session: Pick<Session.Any, 'accessKey' | 'accessKeys'>) => void
    /**
     * Records the registration that `signed` attached, after another sender, such as an MPP endpoint
     * that broadcasts a charge, reports that the transaction landed. `confirm` reads the access key
     * of that registration on the chain, and only a result of `true` records it. Ignores a
     * transaction that attached no key authorization, without a call of `confirm`.
     */
    landed: (
      signed: string,
      confirm: (accessKey: Address.Address) => Promise<boolean>,
    ) => void
    /** The payment of each signer and RPC fill, shared only by charges of the same request. */
    payments: WeakMap<object, object>
    /**
     * Returns `account`, whose key authorization stays unattached once the chain registered its
     * access key.
     */
    track: (account: Account.AccessKeyAccount) => Account.AccessKeyAccount
    /**
     * Waits until no other payment carries the authorization of the access key of `key`, so
     * concurrent payments of an access key that the chain does not hold attach it once. Resolves
     * with `undefined` once the chain holds the access key, else with the function that ends the
     * turn, which the payment calls once it settles. A turn expires after 5 seconds, and one waiting
     * payment then takes it, so a payment that stalls blocks the others no longer.
     */
    turn: (
      key: KeyAuthorizationManager.Key,
      options?: Registrations.turn.Options,
    ) => Promise<(() => void) | undefined>
    /**
     * Returns `transport` of the chain of `chainId`, whose landed transactions record their
     * registrations, and whose refused fills drop stale ones. Aborting `signal` releases an
     * unsigned fill's hold, and refuses the send of a signed transaction.
     */
    watch: (
      transport: Transport,
      options: Registrations.watch.Options,
    ) => Transport
  }

  namespace Registrations {
    namespace change {
      type Options = {
        /** The limits that the change set, in base units. Absent for a change of the scopes alone. */
        limits?:
          | readonly { limit: bigint; token: Address.Address }[]
          | undefined
      }
    }

    namespace turn {
      type Options = {
        /**
         * The key authorizations of the payment's account. If it holds none for `key`, the payment
         * attaches none, and takes no turn. Absent, the payment takes a turn whenever the chain does
         * not hold the access key.
         */
        keyAuthorizationManager?:
          | Pick<KeyAuthorizationManager.KeyAuthorizationManager, 'get'>
          | undefined
        /** Ends the wait for an earlier payment. Its abort rejects with the signal's reason. */
        signal?: AbortSignal | undefined
      }
    }

    namespace watch {
      type Options = {
        /** The chain of the transport. */
        chainId: number
        /**
         * Ends each fill and each transaction that did not send yet. They reject with an error of the
         * instance, which Viem takes for no answer of the node. Absent, nothing ends them.
         */
        signal?: AbortSignal | undefined
      }
    }
  }

  /**
   * `accounts.viem`: the default client, which a call configures. The default client holds the
   * instance's chain, its transport, and an account that follows the instance's session. Each Viem
   * action of `viem/tempo` is a member, such as `accounts.token.transferSync`. A call returns a
   * client with the {@link Overrides}. A call that names at most `chainId` returns one cached
   * client for each chain.
   *
   * Outside a page, the client's transport refuses each request that fills or estimates a
   * transaction with an expired access key that this app holds, on the client's chain, so the node
   * never receives it. The client takes the transaction's error from the causes of Viem's error.
   * The transaction's rejection then starts a read of the session, which empties the expired session
   * and revokes its refresh token, so the status changes to `signedOut`. Reads and the owner's
   * signatures stay until that read.
   *
   * @throws {Error} When `chainId`, or the instance's `chainId`, is not a Tempo chain and its
   *   options name no `chain`. The chain's definition, returned as `chain`, resolves it.
   * @throws {Accounts.AccessKeyRequiredError} For a transaction of an account whose session holds
   *   no access key on the client's chain, unless a retry of `accessKey` requests one. Also for
   *   `accounts.viem({ session })` with a session without an access key. Outside a page, also for a
   *   transaction of an expired access key, while an access key on another chain keeps the session.
   * @throws {Accounts.SignedOutError} When an action reads the account while the instance holds no
   *   session, and, outside a page, for a transaction of an expired access key that this app holds
   *   on the client's chain. Before the instance reads its saved session, the message names
   *   `session.get`, which restores it. Also for a transaction whose retry waits on its screen, or
   *   on its device grant, when a sign-out ends the session. The screen closes then.
   * @throws {RetryAccountError} For a transaction whose retry signed in for a new access key, when
   *   the sign-in returned another user or Tempo Account.
   * @throws {RetryClosedError} For a transaction whose retry the user ended.
   *
   * @example
   * ```ts
   * import { Accounts } from 'accounts'
   * import { backend, viem } from 'accounts/plugins'
   * import { Addresses } from 'viem/tempo'
   * import { tempoTestnet } from 'viem/tempo/chains'
   *
   * const accounts = Accounts.create({ plugins: [backend(), viem()] })
   *
   * await accounts.token.transferSync({ amount, to, token: Addresses.ousd })
   * await accounts
   *   .viem({ chainId: tempoTestnet.id })
   *   .token.transferSync({ amount, to, token: Addresses.ousd })
   *
   * // A signal ends the wait of one call on a retry's screen.
   * const controller = new AbortController()
   * await accounts
   *   .viem({ retry: { signal: controller.signal } })
   *   .token.transferSync({ amount, to, token: Addresses.ousd })
   *
   * // On a backend, a fixed session's access key signs for one request.
   * const session = await accounts.backend.get({ id })
   * if (session?.method === 'tempo-id')
   *   await accounts
   *     .viem({ session })
   *     .token.transferSync({ amount, to, token: Addresses.ousd })
   * ```
   */
  type Namespace = Client & ((overrides?: Overrides) => Client)
}

/**
 * Returns the retries of a client: the plugin's `retry`, with the call's `retry` over it. A call's
 * object turns on or off the kinds that it names, and keeps the plugin's other kinds.
 */
function merge(
  plugin: viem.RetryOptions,
  call: viem.RetryOptions | undefined,
): viem.RetryOptions {
  if (call === undefined || typeof call === 'boolean') return call ?? plugin
  const base =
    plugin === false
      ? { accessKey: false, balance: false, limit: false }
      : plugin === true
        ? {}
        : plugin
  return { ...base, ...call }
}

/** What the user closed, for each kind of failure, in the message of {@link RetryClosedError}. */
const closedMessages = {
  accessKey: 'The user closed the sign-in for a new access key.',
  balance: 'The user closed the deposit page before a deposit arrived.',
  limit: 'The user closed the sign-in for a new access key with a new limit.',
} as const satisfies Record<Retry.Kind, string>

/**
 * What the user denied, outside a page (`device`) or on Tempo ID's page (`page`), for each kind of
 * failure, in the message of {@link RetryClosedError}.
 */
const deniedMessages = {
  device: {
    accessKey: 'The user denied the device code for a new access key.',
    balance: 'The user denied the device code for a deposit.',
    limit:
      'The user denied the device code for a new access key with a new limit.',
  },
  page: {
    accessKey: 'The user denied the new access key.',
    balance: 'The user denied the deposit.',
    limit: 'The user denied the new access key with a new limit.',
  },
} as const satisfies Record<
  NonNullable<RetryClosedError.Options['denied']>,
  Record<Retry.Kind, string>
>

/** Tempo's chains, which a chain ID without a `chain` in its options uses. */
const defaultChains = [tempo, tempoTestnet, tempoDevnet, tempoLocalnet] as const

/** The most access keys that an instance records as registered on the chain. */
const registeredLimit = 10_000

/**
 * How long a fill waits for the store's read of a registration mark, in milliseconds. A read that
 * stalls, such as on a store that queues commands while it reconnects, then changes nothing.
 */
const markReadLimit = 1_000

/**
 * How long a fill waits for the store's lock of a registration, beyond the round trips of a free
 * lock, before it reads the mark again, in milliseconds. So the first transaction of an access key
 * reads nothing more. A hold of another instance spans at least a fill and a send.
 */
const contendedWait = 50

/** The namespace that the `device` plugin adds to an instance, absent without the plugin. */
type Devices = Partial<Plugin.Namespaces<readonly [ReturnType<typeof device>]>>

/** A screen of the retry. `fix` sets `funding` outside a page. */
type Screen = {
  /** The Tempo Account that the deposit funds. */
  address: `0x${string}`
  /**
   * Outside a page, the wait for the deposit, which the first call that waits starts. It ends once
   * the deposit arrives, or once no call waits on it.
   */
  deposit?: machines.screen.Actor | undefined
  /** The failure that the screen resolves. */
  failure: Retry.Failure
  /** Outside a page, the balance that the deposit reaches. */
  funding?: { amount: bigint; token: `0x${string}` } | undefined
}

/**
 * How long a retry outside a page waits for a deposit after the approval of its device grant, in
 * milliseconds.
 */
const depositLimit = 600_000

/** The grant of a retry's request: its expiry in Unix seconds, and its lifetime in seconds. */
type Granted = { expiry: number; lifetime: number | undefined }

/**
 * How long a retry can take until its transaction sends, in seconds: the longest lifetime of a
 * device code, 10 minutes, and a minute to send after an approval at its end. Tempo ID refuses an
 * approval after the requested expiry, and the chain a transaction after it, so a new access key
 * keeps the old one's expiry only if that expiry is later.
 */
const approvalTime = 660

/** How often a retry outside a page reads the balance while it waits for a deposit, in milliseconds. */
const depositInterval = 2_000

/**
 * How long a payment holds the turn of its access key before another payment can take it, in
 * milliseconds. A payment that stalls, such as at an endpoint that never answers, then blocks the
 * others no longer. A charge that the endpoint broadcasts lands within a few blocks.
 */
const turnLimit = 5_000

/**
 * How long a transaction of an access key counts as in flight without its send, in milliseconds. A
 * preparation that no send follows, such as of a request that the app never sends, then gives the next
 * transaction of the account the protocol nonce again.
 */
const sendLimit = 30_000

/**
 * How long a transaction waits for the claim of the protocol nonce by another instance of the origin,
 * in milliseconds, counted from that instance's start of its hold: the longest that one transaction
 * holds it, from its preparation until its send settles.
 */
const claimLimit = turnLimit + sendLimit

/** The key of a prepared request that holds the claim of the protocol nonce that it took. */
const claimOf = Symbol('claim')

/** A transaction in flight. Its identity tells apart two that expire at once. */
type Sending = {
  /** Whether the transaction takes the claim of the protocol nonce. */
  claimed?: boolean | undefined
  /** When the transaction counts as in flight no longer, in milliseconds. */
  expiresAt: number
}

/** A transaction's claim of an account's protocol nonce. */
type NonceClaim = {
  /** The entry of the transaction in `sending`. */
  entry: Sending
  /** The transaction, among those of the instance that share the claim. */
  holder: symbol
  /** The name of the claim, as `claimName` returns it. */
  name: string
  /** Whether an earlier preparation of the request took the claim. */
  prepared?: boolean | undefined
}

/**
 * Returns the name of the Web Lock that claims the protocol nonce of the account `address` on the
 * chain `chainId`. Each chain counts a nonce of its own.
 */
function claimName(address: string, chainId: number) {
  return `tempo-id:nonce:${chainId}:${address}`
}

/** How long Viem keeps a transaction of an expiring nonce valid, in seconds. */
const expiringLifetime = 270

/** How long the node lets a transaction of an expiring nonce stay valid, in seconds. */
const expiringLimit = 300

/**
 * Returns whether `request` must stay valid for longer than an expiring nonce allows: a coordinated
 * transaction, whose other owners approve it later, one that starts to be valid later, or one whose
 * own deadline is later.
 */
function outlasts(request: Prepare.Request) {
  const { owner, validAfter, validBefore } = request
  if (owner !== undefined) return true
  const now = Date.now() / 1000
  if (validBefore !== undefined)
    return Number(validBefore) > now + expiringLimit
  return Number(validAfter ?? 0) > now
}

/** Returns the name of the fill of `request` by its nonce and its deadline. */
function deadlineName(request: Prepare.Request) {
  return `${String(request.nonce)}:${String(request.validBefore)}`
}

/**
 * How long a hold waits for the signature of a filled transaction, in milliseconds. A fill that no
 * signature follows, such as a preview of the transaction, then holds the next fill no longer.
 */
const signLimit = 1_000

/**
 * How long one hold can keep the lock of its registration, in milliseconds. The owner can read the
 * mark, fill, wait for its signature, then send. A waiter retires a hold only past all four windows,
 * even if its Worker dropped the timers, or if the browser suspended its tab.
 */
const holdLimit = markReadLimit + turnLimit + signLimit + turnLimit

/** The turn of a payment whose transaction carries the authorization of a registration. */
type Turn = {
  /** Ends the turn, so each payment that waits for it wakes. */
  end: () => void
  /** Settles once the payment ends its turn. */
  ended: Promise<void>
  /** When the turn expires, in Unix milliseconds. */
  expiresAt: number
  /** Whether a send that carried the authorization failed, so that the turn lasts until it expires. */
  kept?: boolean | undefined
}

/** Returns a promise that settles with `read`, or after {@link markReadLimit}, whichever ends first. */
async function wait(read: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    read,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, markReadLimit)
    }),
  ])
  clearTimeout(timer)
}

/** The methods that fill or estimate a transaction before it is signed, with its `keyId`. */
const prepares = new Set(['eth_estimateGas', 'eth_fillTransaction'])

/** The methods that send a signed transaction. */
const sends = new Set(['eth_sendRawTransaction', 'eth_sendRawTransactionSync'])

/** The nonce and call fields of a transaction, as a fill returns them or as Viem signs them. */
type Nonced = {
  /** The calls, as a fill returns them, or as Viem signs a transaction of several. */
  calls?:
    | readonly { data?: unknown; input?: unknown; to?: unknown }[]
    | undefined
  /** The data of a transaction of one call, as Viem signs it. */
  data?: unknown
  /** The nonce, as a number, a bigint, or a hex string. */
  nonce?: unknown
  /** The nonce key, as a bigint or a hex string. Absent for the protocol nonce. */
  nonceKey?: unknown
  /** The target of a transaction of one call, as Viem signs it. */
  to?: unknown
}

/**
 * Returns the name of the filled transaction of the registration `name` by its nonce and calls, or
 * `undefined` for a nonce that does not parse. Sequential transactions of the protocol nonce share
 * a nonce, so their calls tell them apart.
 */
function nonceName(name: string, transaction: Nonced) {
  const { nonce, nonceKey } = transaction
  try {
    const parse = (value: unknown) =>
      typeof value === 'bigint' ||
      typeof value === 'number' ||
      typeof value === 'string'
        ? BigInt(value)
        : 0n
    const text = (value: unknown) =>
      typeof value === 'string' ? value.toLowerCase() : ''
    const calls = (
      transaction.calls?.length
        ? transaction.calls
        : [{ data: transaction.data, to: transaction.to }]
    )
      .map(
        (call) => `${text(call.to)}:${text(call.data ?? call.input) || '0x'}`,
      )
      .join(',')
    return `${name}:${parse(nonceKey)}:${parse(nonce)}:${calls}`
  } catch {
    return undefined
  }
}

/** A registration of an access key on the chain, which the instance records. */
type Registration = {
  /** When the access key expires, in milliseconds, or 0 for an access key that never expires. */
  expiresAt: number
  /** The hold of the transaction's fill, as `machines.hold` counted it. Absent without a hold. */
  hold?: number | undefined
  /**
   * The limits that a change of the access key set, in base units, in place of the signed limits of
   * the same tokens. Absent without a change.
   */
  limits?:
    | readonly { limit: `0x${string}`; token: Address.Address }[]
    | undefined
  /** The key of the registration in the store. */
  name: string
}

/** Returns whether `error`, or an error in its causes, is in `options.refusals`. */
function refused(error: unknown, options: { refusals: WeakSet<Error> }) {
  for (
    let cause: unknown = error;
    cause;
    cause = (cause as { cause?: unknown }).cause
  )
    if (cause instanceof Error && options.refusals.has(cause)) return true
  return false
}

/** Returns whether `reason` is a refusal of Tempo ID that ends the instance's session. */
function refusedSession(reason: unknown) {
  return reason instanceof RequestError && reason.signedIn === true
}

/**
 * Returns whether `value`, the result of a send or of a receipt read, is the receipt of a
 * transaction that the chain included, with the status `0x1` or the status `0x0` of a revert.
 */
function included(value: unknown) {
  const { status } = (value ?? {}) as { status?: unknown }
  return status === '0x1' || status === '0x0'
}

/**
 * Returns whether the node refused a request with the error `options.name`, such as
 * `KeyAlreadyExists`, in `error` or its causes. A bundle can hold two copies of Viem's errors, so
 * the causes are read by shape.
 */
function refusedWith(error: unknown, options: refusedWith.Options) {
  for (
    let cause: unknown = error;
    cause;
    cause = (cause as { cause?: unknown }).cause
  )
    if (String((cause as { details?: unknown }).details).includes(options.name))
      return true
  return false
}

/**
 * Returns whether the node reverted the call of `error`, which Viem rethrows from a fill instead of
 * sending the transaction.
 */
function reverted(error: unknown) {
  for (
    let cause: unknown = error;
    cause;
    cause = (cause as { cause?: unknown }).cause
  ) {
    const { code, message } = cause as { code?: unknown; message?: unknown }
    if (
      code === 3 ||
      /execution reverted|gas required exceeds allowance/.test(String(message))
    )
      return true
  }
  return false
}

/**
 * Returns the hash of the transaction `signed` if `error` shows that the node took it and stopped
 * waiting for its receipt, as EIP-7966 defines. A relay can change the bytes that it sends, so the
 * hash of the node goes first, as in Viem.
 */
function pendingHash(error: unknown, signed: `0x${string}`) {
  for (
    let cause: unknown = error;
    cause;
    cause = (cause as { cause?: unknown }).cause
  ) {
    const { code, data } = cause as { code?: unknown; data?: unknown }
    if (code !== 4) continue
    return typeof data === 'string' && isHash(data) ? data : keccak256(signed)
  }
  return undefined
}

/**
 * Returns the name of the transaction of the registration `name` whose fill failed, which Viem
 * sends without the fill's nonce.
 */
function unfilledName(name: string) {
  return `${name}:unfilled`
}

declare namespace refusedWith {
  type Options = {
    /** The node's error name, such as `SpendingLimitExceeded`, which the refusal's details hold. */
    name: string
  }
}

/**
 * Returns the `Accounts.SignedOutError` or `Accounts.AccessKeyRequiredError` among the causes of
 * `error`, which `refuse` and `expiring` throw inside Viem's action, or `error` without one.
 */
function lapsedCause(error: unknown) {
  for (
    let cause: unknown = error;
    cause;
    cause = (cause as { cause?: unknown }).cause
  )
    if (
      cause instanceof SignedOutError ||
      cause instanceof AccessKeyRequiredError
    )
      return cause
  return error
}

/**
 * Returns the limits of `lists`, where the first limit of each token wins, or `undefined` if no list
 * holds one. A list from the store or a message can hold any value, so a malformed limit is left out.
 */
function joinLimits(lists: readonly unknown[]): Registration['limits'] {
  const joined = lists
    .flatMap((limits) => (Array.isArray(limits) ? (limits as unknown[]) : []))
    .filter((entry): entry is NonNullable<Registration['limits']>[number] => {
      const { limit, token } = (entry ?? {}) as Record<string, unknown>
      return (
        typeof limit === 'string' &&
        /^0x[0-9a-f]+$/i.test(limit) &&
        typeof token === 'string' &&
        Address.validate(token, { strict: false })
      )
    })
    .filter(
      (entry, index, entries) =>
        entries.findIndex((other) =>
          Address.isEqual(other.token, entry.token),
        ) === index,
    )
  return joined.length > 0 ? joined : undefined
}

/** Returns the store key of the registration of the session's access key `accessKey`. */
function markName(accessKey: NonNullable<Session.Any['accessKey']>) {
  const { address, chainId } = KeyAuthorization.fromRpc(
    accessKey.keyAuthorization,
  )
  return registrationName({
    accessKey: address,
    address: accessKey.account,
    chainId: Number(chainId),
  })
}

/**
 * Returns a `lock` of Web Locks, for a store that has none, or `undefined` where the runtime has no
 * Web Locks. Its wait rejects once the current holder outlasts the longest hold, such as a suspended
 * tab, and the fill then starts without the lock.
 */
function webLocks(
  options: webLocks.Options = {},
): WebLock.create.ReturnType | undefined {
  const { longest = holdLimit } = options
  const locks = (globalThis.navigator as { locks?: LockManager } | undefined)
    ?.locks
  if (!locks) return undefined
  return WebLock.create(locks, { longest })
}

declare namespace webLocks {
  type Options = {
    /** How long one holder may hold the lock, in milliseconds. Defaults to {@link holdLimit}. */
    longest?: number | undefined
  }
}

/**
 * Returns the `lock` of a claim of the protocol nonce on `store`, or `undefined` where neither
 * lock exists. A Web Lock orders the instances of the origin, or of one process outside a browser. A
 * `private` store, such as `Store.file`, serves several processes of one user, so its own lock
 * then orders those. The lock of a database adds round trips to each transaction, so its processes
 * use `shared` instead.
 */
function claimLock(store: Store | undefined): Store['lock'] {
  const web = webLocks({ longest: claimLimit })
  if (!store?.private || store.local || !store.lock) return web?.lock
  if (!web) return (key, fn, options) => store.lock!(key, fn, options)
  // Every instance takes the Web Lock before the store's lock, so no two hold one each and wait.
  return async (key, fn, options) => {
    let entered = false
    try {
      return await web.lock(
        key,
        () => {
          entered = true
          return store.lock!(key, fn, options)
        },
        options,
      )
    } catch (error) {
      // The holder's time of the Web Lock counts its wait for another process, so a wait for the Web
      // Lock can end while the holder still waits for the store's lock. The instance then takes the
      // store's lock alone, which orders it after that holder too.
      if (entered || options?.signal?.aborted) throw error
      return await store.lock!(key, fn, options)
    }
  }
}

/** Returns the store key of the registration of the access key of `key` on its chain. */
function registrationName(key: KeyAuthorizationManager.Key) {
  return `tempo-id:registered:${JSON.stringify([Number(key.chainId), key.address.toLowerCase(), key.accessKey.toLowerCase()])}`
}

/** A chain with the formatters of Tempo's chains, which type the Tempo fields of each action. */
type TempoChain = Chain & Pick<typeof tempo, 'formatters'>

declare namespace Prepare {
  /** The fields of a transaction request that the preparation hook of `coordinate` reads. */
  type Request = {
    /** The account that signs the transaction. */
    account?:
      | {
          /** The address of the access key, for an account of an access key. */
          accessKeyAddress?: string | undefined
          address?: string
          /** The key authorizations of an account of an access key. */
          keyAuthorizationManager?:
            | KeyAuthorizationManager.KeyAuthorizationManager
            | undefined
          source?: string
        }
      | undefined
    /** The chain of the request. */
    chain?: { id: number } | undefined
    /** The chain ID of the request. */
    chainId?: number | undefined
    /** The claim of the protocol nonce that the request took. Absent for none. */
    [claimOf]?: NonceClaim | undefined
    /** The fee payer of the transaction, absent when the account pays the fee. */
    feePayer?: unknown
    /** The key authorization that the transaction carries. Absent before the fill attaches one. */
    keyAuthorization?: unknown
    /** The nonce of the request, absent when the node fills it. */
    nonce?: unknown
    /** The nonce key of the request, absent for the protocol nonce. */
    nonceKey?: unknown
    /** The owner that approves a coordinated transaction. Absent for any other. */
    owner?: unknown
    /** The fields that the preparation fills. */
    parameters?: readonly string[] | undefined
    /** The Unix seconds from which the transaction is valid. Absent for no start. */
    validAfter?: bigint | number | undefined
    /** The Unix seconds until which the transaction is valid. Absent for no end. */
    validBefore?: bigint | number | undefined
  }

  /** The arguments of the preparation hook of a chain. */
  type Args = {
    /** The client that prepares the transaction. */
    client: Client
    /** The error of the fill, in the phase `afterFillTransactionError`. */
    error?: unknown
    /** The phase of the preparation. */
    phase: string
  }
}

/**
 * Creates a Tempo client with an account and a chain, so its type holds both. Its `verifyHash`,
 * `verifyMessage`, and `verifyTypedData` take the app's `accessToken`, and count an access key's
 * signature only when the token names the access key, as `Verify.hash` describes. Its
 * `verifySiweMessage` refuses a message that names the zero address, and an access key's signature,
 * as `Verify.siweMessage` describes.
 */
function build(
  parameters: Omit<
    NonNullable<Parameters<typeof createClient>[0]>,
    'account' | 'chain' | 'transport'
  > & { account: LocalAccount; chain: Chain; transport: Transport },
  options: { verifier: () => Promise<AccessToken.create.ReturnType> },
) {
  const { verifier } = options
  // Each chain of the plugin is one of Tempo's, or the options' `chain` of a Tempo chain, so it
  // holds Tempo's formatters. Their type adds the Tempo fields to each action, such as `calls`.
  const client = createClient({
    ...parameters,
    chain: parameters.chain as TempoChain,
  })
  // Verification reads the chain and signs nothing, so it runs on a client without the account. A
  // signed-out instance's account throws at each read, such as Viem's read of a call's `from`.
  let reader: Client<Transport, Chain> | undefined
  const read = () =>
    (reader ??= createClient({ ...parameters, account: undefined }))
  return client.extend(() => ({
    verifyHash: async (parameters: Omit<Verify.hash.Options, 'verifier'>) =>
      (await import('../internal/viem/Verify.js')).hash(read(), {
        ...parameters,
        verifier,
      }),
    verifyMessage: async (
      parameters: Omit<Verify.message.Options, 'verifier'>,
    ) =>
      (await import('../internal/viem/Verify.js')).message(read(), {
        ...parameters,
        verifier,
      }),
    verifySiweMessage: async (parameters: Verify.siweMessage.Options) =>
      (await import('../internal/viem/Verify.js')).siweMessage(
        read(),
        parameters,
      ),
    verifyTypedData: async (
      parameters: Omit<Verify.typedData.Options, 'verifier'>,
    ) =>
      (await import('../internal/viem/Verify.js')).typedData(read(), {
        ...parameters,
        verifier,
      }),
  }))
}

/**
 * Returns whether the access key of `session` on the chain `options.chainId`, in `accessKey` or
 * `accessKeys`, expired. Only an access key that this app holds, with its material, signs here.
 * Another app's access key leaves the owner to sign. An access key on another chain that still
 * lives keeps the session, but not this access key.
 */
function lapsed(
  session: Pick<Session.Any, 'accessKey' | 'accessKeys'> | undefined,
  options: lapsed.Options,
) {
  const accessKey = accessKeyOn(session, options)
  if (!accessKey) return false
  if (!AccessKey_internal.held(accessKey)) return false
  return AccessKey_internal.expired(accessKey)
}

/**
 * Returns the error of a transaction of an access key that `lapsed` reports:
 * `Accounts.SignedOutError` once the session expired, or `Accounts.AccessKeyRequiredError` while an
 * access key on another chain keeps it, as an account that `Signer.fromSession` reads anew throws.
 */
function lapse(session: Session.Any | undefined) {
  return !session || Session.expired(session)
    ? new SignedOutError()
    : new AccessKeyRequiredError()
}

/**
 * Returns the error of a transaction of a fixed session's access key that `lapsed` reports:
 * `Accounts.AccessKeyRequiredError` while an access key of the session on another chain lives, or
 * else `Accounts.SignedOutError`, as `lapse` returns for the instance's session.
 */
function lapse_fixed(session: Pick<Session.Any, 'accessKey' | 'accessKeys'>) {
  const live = [session.accessKey, ...(session.accessKeys ?? [])].some(
    (entry) => entry && !AccessKey_internal.expired(entry),
  )
  return live ? new AccessKeyRequiredError() : new SignedOutError()
}

declare namespace lapsed {
  type Options = {
    /** The chain of the client that signs. */
    chainId: number
  }
}

/** The fields of a transaction's parameters that decide who approves it as an owner. */
type Coordinated = {
  /** The sender, or absent for the client's account. */
  account?:
    | Account.Account
    | Account.ConfigurableAccount
    | `0x${string}`
    | null
    | undefined
  /** The hash of a stored operation that the transaction approves. */
  hash?: `0x${string}` | undefined
  /** The owner that approves, which the call names itself. */
  owner?: unknown
}

/** The members of a client that are its settings, not its actions, which the instance leaves out. */
const internal = new Set<string>([
  'account',
  'batch',
  'cacheTime',
  'ccipRead',
  'chain',
  'dataSuffix',
  'extend',
  'key',
  'name',
  'pollingInterval',
  'request',
  'scope',
  'tokens',
  'transport',
  'type',
  'uid',
] satisfies readonly viem.Internal[])

/** The actions of a client that the instance's own members replace. */
const shadowed = new Set<string>(['switchChain'] satisfies viem.Shadowed[])

/**
 * Returns an action of `value`'s shape, whose calls run the action at `options.path` of the
 * namespace at the call. An app can hold an action, such as `accounts.token`, across a
 * `switchChain`, and its calls then run on the selected chain's client.
 */
function deferred(
  value: unknown,
  options: { path: readonly string[]; resolve: () => unknown },
): unknown {
  const { path, resolve } = options
  const lookup = () =>
    path.reduce<unknown>(
      (target, key) => (target as Record<string, unknown>)[key],
      resolve(),
    )
  // An action's helpers, such as `transfer.estimateGas` and `transfer.simulate`, defer too.
  const members = (target: object) =>
    Object.fromEntries(
      Object.entries(target).map(([key, entry]) => [
        key,
        deferred(entry, { path: [...path, key], resolve }),
      ]),
    )
  if (typeof value === 'function')
    return Object.assign(
      (...args: readonly unknown[]) =>
        (lookup() as (...args: readonly unknown[]) => unknown)(...args),
      members(value),
    )
  // Data, such as an ABI, is the same on every chain.
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return value
  return members(value)
}

/**
 * Sends a payment of `accounts.pay` with the session's access key, and returns its transaction.
 * Returns `undefined` for a payment that the access key does not send, which the payment page takes.
 */
type Sender = (
  payment: Payment,
) => Promise<{ transaction: `0x${string}` } | undefined> | undefined

/** Returns the access key of `session` on `options.chainId`, from `accessKey` or `accessKeys`. */
function accessKeyOn(
  session: Pick<Session.Any, 'accessKey' | 'accessKeys'> | undefined,
  options: { chainId: number },
) {
  return [session?.accessKey, ...(session?.accessKeys ?? [])].find(
    (entry) => entry && Number(entry.chainId) === options.chainId,
  )
}

/**
 * Returns whether `session` belongs to the user of `state`, and, if `state` holds an access key on
 * the chain of `options.chainId`, holds an access key of the same account there.
 */
function holds(
  session: Session.Any | undefined,
  state: Session.Any,
  options: { chainId: number },
) {
  if (!Session.same(session, state)) return false
  const started = accessKeyOn(state, options)
  if (!started) return true
  const next = accessKeyOn(session, options)
  return !!next && Address.isEqual(next.account, started.account)
}

/**
 * Returns what the transfer of `options.transfer` lacked, if `error` is the revert of its receipt.
 * `limit` stands for a limit of the access key that signed the transfer and that no longer holds the
 * amount, such as after the transfer's own fee spent the rest. For a balance below the amount, it
 * returns Viem's `TokenInsufficientBalanceError`, as the node's refusal of a fill reads, with
 * `error` as its cause. Viem replays a reverted transfer on the parent block, which holds neither
 * the fee nor an earlier transfer of the block, so its own error names no balance. A revert that the
 * replay names, such as one of a transfer policy, stands. The limit and the balance are those after
 * the transfer's block, so a transfer of a later block changes nothing. If both are below the amount,
 * the cause is unknown, so it returns `undefined`. For a low balance, a second replay after the block
 * must name the balance too, since the block can hold another cause, such as a new transfer policy.
 *
 * The limit and the balance take one round, only for a reverted receipt, and the second replay one
 * more, only for a low balance. A failed read, and an
 * access key without limits, return `undefined`, so the error stands.
 */
async function reverted_shortage(
  error: unknown,
  options: reverted_shortage.Options,
) {
  const { chainId, client, memo, sessions, signer, to, transfer } = options
  const seen = new Set<unknown>()
  let current = error
  // Several copies of Viem can load, so the error's name identifies it.
  while (
    current instanceof Error &&
    !seen.has(current) &&
    current.name !== 'TransactionReceiptRevertedError'
  ) {
    seen.add(current)
    current = current.cause
  }
  if (!(current instanceof Error) || seen.has(current)) return undefined
  // A credit earlier in the block can fund a transfer that the replay refuses for a low balance.
  const { errorName } = ExecutionError.from(error as Error)
  if (errorName !== 'unknown' && errorName !== 'InsufficientBalance')
    return undefined

  const { receipt } = current as Error & {
    receipt: {
      blockNumber: bigint
      /** Absent in a receipt of a node that names no hash. */
      transactionHash?: string | null | undefined
    }
  }
  const keyId = signer(receipt.transactionHash)
  const accessKeys = sessions.flatMap(
    (session) => accessKeyOn(session, { chainId }) ?? [],
  )
  // Without a known signer, only an access key that every session holds is known to have signed.
  const signedBy = (keyId ??
    accessKeys[0]?.keyAuthorization.keyId) as `0x${string}`
  const matches = accessKeys.filter((accessKey) =>
    Address.isEqual(accessKey.keyAuthorization.keyId, signedBy),
  )
  if (!keyId && matches.length < accessKeys.length) return undefined
  const [accessKey] = matches
  if (!accessKey?.keyAuthorization.limits) return undefined
  // A balance short of the amount reverts the transfer too, and a grant of a limit funds no
  // payment, so only an account that holds the amount reads a spent limit.
  const [read, balance] = await Promise.all([
    Actions.accessKey
      .getRemainingLimit(client, {
        accessKey: accessKey.keyAuthorization.keyId,
        account: accessKey.account,
        blockNumber: receipt.blockNumber,
        token: transfer.token,
      })
      .catch(() => undefined),
    // TIP-20 tokens hold 6 decimals, so the read sends no `decimals` call.
    Actions.token
      .getBalance(client, {
        account: accessKey.account,
        blockNumber: receipt.blockNumber,
        decimals: 6,
        token: transfer.token,
      })
      .catch(() => undefined),
  ])
  if (!balance || !read) return undefined
  if (balance.amount < transfer.amount) {
    // Viem's error names the low balance already.
    if (errorName === 'InsufficientBalance') return undefined
    // A later transfer of the block can lower the balance after a spent limit reverted this one. With
    // both short, neither is known as the cause.
    if (read.remaining < transfer.amount) return undefined
    // The token checks its pause and its transfer policy before the balance.
    const { data } = Actions.token.transfer.call(client, {
      ...transfer,
      ...(memo ? { memo } : {}),
      to,
    })
    const refusal = await call(client, {
      account: accessKey.account,
      blockNumber: receipt.blockNumber,
      data,
      to: transfer.token,
    }).then(
      () => undefined,
      (error: Error) => ExecutionError.from(error),
    )
    if (refusal?.errorName !== 'InsufficientBalance') return undefined
    return new Actions.token.TokenInsufficientBalanceError({
      cause: error as BaseError,
      decimals: 6,
      error: ExecutionError.from(
        encodeErrorResult({
          abi: Abis.tip20,
          args: [balance.amount, transfer.amount, transfer.token],
          errorName: 'InsufficientBalance',
        }),
      ) as ConstructorParameters<
        typeof Actions.token.TokenInsufficientBalanceError
      >[0]['error'],
      hints: ['Fund the account or lower the amount.'],
    })
  }
  return read.remaining < transfer.amount ? 'limit' : undefined
}

declare namespace reverted_shortage {
  type Options = {
    /** The chain of the transfer. */
    chainId: number
    /** The client that sent the transfer, which reads the limit. */
    client: Client
    /** The memo of the transfer. */
    memo?: Payment['memo']
    /** The sessions that can hold the access key that signed the transfer, the likeliest first. */
    sessions: readonly (
      | Pick<Session.Any, 'accessKey' | 'accessKeys'>
      | undefined
    )[]
    /** Returns the access key that signed the transaction of `hash`, if known. */
    signer: (hash: string | null | undefined) => string | undefined
    /** The recipient of the transfer. */
    to: Payment['to']
    /** The transfer, in base units, as `Token.payable` returns it. */
    transfer: Token.payable.ReturnType
  }
}

/** The state machines that this module runs. */
export namespace machines {
  /**
   * The machine of an instance's claim of one account's protocol nonce, among the instances of the
   * origin, or of the processes on a `Store.file`. The transaction that takes the nonce holds the
   * claim until its send settles, and at most {@link sendLimit}. A refusal that ends its preparation,
   * such as for a spent limit, ends the claim, unless another transaction of the instance took the
   * claim over and still holds it.
   * One that no signature follows otherwise, such as a prepared request that the app never sends,
   * holds it for at most {@link turnLimit}. The `lock` actor asks for the lock in `claiming`, and waits for
   * another instance's claim, at most {@link claimLimit}. It holds the lock in `held` and
   * `sending`.
   *
   * | State       | The protocol nonce                                                           |
   * | ----------- | ---------------------------------------------------------------------------- |
   * | `claiming`  | Asked for by a transaction of the instance, until another instance ends it   |
   * | `free`      | Claimed by no transaction of the instance, or by one whose wait or lock ended |
   * | `held`      | Held only by transactions in preparation, so other instances wait            |
   * | `releasing` | Given up, until the lock ends                                                |
   * | `sending`   | Held by a signed transaction, until the send of the last one settles         |
   */
  export const claim = setup({
    actions: {
      /** Forgets every transaction, once the lock ended. */
      clear: assign({ holders: [], signed: [] }),
      /** Drops the transaction of the event. */
      drop: assign((args) => {
        assertEvent(args.event, ['fill.refused', 'send.end'])
        const { holder } = args.event
        return {
          holders: args.context.holders.filter((value) => value !== holder),
          signed: args.context.signed.filter((value) => value !== holder),
        }
      }),
      /** Tells `lock` to end the lock. It reports the end with `lock.end`. */
      end: sendTo('lock', { type: 'release' }),
      /** Drops the signed transactions, whose sends took the whole limit. */
      expire: assign((args) => ({
        holders: args.context.holders.filter(
          (value) => !args.context.signed.includes(value),
        ),
        signed: [],
      })),
      /** Starts `lock`, which asks for the lock. */
      lock: spawnChild('lock', { id: 'lock' }),
      /** Counts the transaction of the event as signed. */
      sign: assign((args) => {
        assertEvent(args.event, 'transaction.signed')
        return { signed: [...args.context.signed, args.event.holder] }
      }),
      /** Stops `lock`. */
      stop: stopChild('lock'),
      /** Adds the transaction that takes the claim. */
      take: assign((args) => {
        assertEvent(args.event, 'claim.start')
        return { holders: [...args.context.holders, args.event.holder] }
      }),
    },
    actors: {
      /** Asks for the lock and holds it. The runner provides it with `claiming`. */
      lock: fromCallback<EventObject>(() => {}),
    },
    delays: { sendLimit, turnLimit },
    guards: {
      /** Whether the transaction of the event holds the claim, and is not signed yet. */
      holds: (args) => {
        assertEvent(args.event, 'transaction.signed')
        const { holders, signed } = args.context
        const { holder } = args.event
        return holders.includes(holder) && !signed.includes(holder)
      },
      /** Whether the transaction of the event is the only one that holds the claim. */
      last: (args) => {
        assertEvent(args.event, ['fill.refused', 'send.end'])
        const { holders } = args.context
        return holders.length === 1 && holders[0] === args.event.holder
      },
      /** Whether the transaction of the event is the only signed one that holds the claim. */
      lastSigned: (args) => {
        assertEvent(args.event, ['fill.refused', 'send.end'])
        const { signed } = args.context
        return signed.length === 1 && signed[0] === args.event.holder
      },
      /** Whether a transaction that holds the claim is not signed yet. */
      preparing: (args) =>
        args.context.holders.some(
          (value) => !args.context.signed.includes(value),
        ),
    },
    types: { context: {} as claim.Context, events: {} as claim.Event },
  }).createMachine({
    context: { holders: [], signed: [] },
    id: 'claim',
    initial: 'free',
    states: {
      claiming: {
        entry: 'lock',
        on: {
          'claim.start': { actions: 'take' },
          // An abort ends the wait of a transaction, and that of the last one stops the lock.
          'fill.refused': [
            { guard: 'last', target: 'free' },
            { actions: 'drop' },
          ],
          'lock.end': { target: 'free' },
          'lock.taken': { target: 'held' },
        },
      },
      free: {
        entry: ['stop', 'clear'],
        on: { 'claim.start': { actions: 'take', target: 'claiming' } },
      },
      held: {
        after: { turnLimit: { target: 'releasing' } },
        on: {
          // The next transaction shares the claim, such as one that outlasts an expiring nonce.
          'claim.start': { actions: 'take', reenter: true, target: 'held' },
          'fill.refused': [
            { guard: 'last', target: 'releasing' },
            { actions: 'drop' },
          ],
          'lock.end': { target: 'free' },
          'send.end': [
            { guard: 'last', target: 'releasing' },
            { actions: 'drop' },
          ],
          'transaction.signed': {
            actions: 'sign',
            guard: 'holds',
            target: 'sending',
          },
        },
      },
      releasing: {
        entry: 'end',
        on: { 'lock.end': { target: 'free' } },
      },
      sending: {
        after: {
          // A transaction that took the claim during the send still gets its own time to prepare.
          sendLimit: [
            { actions: 'expire', guard: 'preparing', target: 'held' },
            { target: 'releasing' },
          ],
        },
        on: {
          // The signed transaction still sends, so the claim keeps its time. The next one's signature
          // starts the time again.
          'claim.start': { actions: 'take' },
          // Once no signed transaction is left, another one that shares the claim still prepares, or
          // waits for its signature.
          'fill.refused': [
            { guard: 'last', target: 'releasing' },
            { actions: 'drop', guard: 'lastSigned', target: 'held' },
            { actions: 'drop' },
          ],
          'lock.end': { target: 'free' },
          'send.end': [
            { guard: 'last', target: 'releasing' },
            { actions: 'drop', guard: 'lastSigned', target: 'held' },
            { actions: 'drop' },
          ],
          // The send of each signed transaction gets the whole limit.
          'transaction.signed': {
            actions: 'sign',
            guard: 'holds',
            reenter: true,
            target: 'sending',
          },
        },
      },
    },
  })

  export declare namespace claim {
    /** The data of a claim. */
    type Context = {
      /** The transactions of the instance that hold the claim, in the order in which they took it. */
      holders: readonly symbol[]
      /** Those of `holders` that the access key signed, whose sends have not settled. */
      signed: readonly symbol[]
    }

    /** An event of a claim. */
    type Event =
      | {
          /** The transaction. */
          holder: symbol
          /** A transaction of the instance asks for the protocol nonce. */
          type: 'claim.start'
        }
      | {
          /** The refused transaction. */
          holder: symbol
          /**
           * A refusal or an abort ended the preparation of a transaction that took the claim or waits
           * for it, or its preparation took another nonce key.
           */
          type: 'fill.refused'
        }
      | {
          /** The lock ended, or the wait or the request for it failed. */
          type: 'lock.end'
        }
      | {
          /** The instance holds the lock. */
          type: 'lock.taken'
        }
      | {
          /** The sent transaction. */
          holder: symbol
          /** The send of a transaction with the protocol nonce settled. */
          type: 'send.end'
        }
      | {
          /** The signed transaction. */
          holder: symbol
          /** The access key signed a transaction with the protocol nonce. */
          type: 'transaction.signed'
        }

    /** A running machine. */
    type Actor = ActorRefFrom<typeof claim>

    /** A snapshot of the machine. */
    type Snapshot = SnapshotFrom<typeof claim>
  }

  /**
   * Returns the actor that asks `lock`, of `claimLock`, for the lock `name` for a claim. It waits
   * for another holder until the wait of `lock` rejects, such as for a suspended tab, then ends. It
   * holds the lock until it receives an event or stops.
   */
  export function claiming(lock: NonNullable<Store['lock']>, name: string) {
    return fromCallback<EventObject>((args) => {
      const controller = new AbortController()
      let release = () => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      args.receive(() => release())
      const end = () => args.sendBack({ type: 'lock.end' })
      lock(
        name,
        async () => {
          args.sendBack({ type: 'lock.taken' })
          await released
        },
        { signal: controller.signal },
      ).then(end, end)
      return () => {
        controller.abort()
        release()
      }
    })
  }

  /**
   * The machine of the hold of one registration, which one transaction whose fill carries its
   * authorization takes at a time. The hold lasts while that transaction can still register the
   * access key, and at most {@link turnLimit} in each stage. A fill result, a signature, or a
   * failure of an earlier, expired hold changes no later one.
   *
   * | State     | The registration                                                              |
   * | --------- | ----------------------------------------------------------------------------- |
   * | `free`    | Held by no transaction, so the next fill that carries it starts               |
   * | `locking` | Taken by a fill that waits for the store's lock, until it holds it             |
   * | `filling` | Carried by a fill in flight                                                    |
   * | `filled`  | Carried by a filled transaction, for {@link signLimit} until its signature     |
   * | `sending` | Carried by a signed transaction, until its receipt or its failure              |
   */
  export const hold = setup({
    actions: {
      /** Starts `lock`, which takes the store's lock of the registration for the hold. */
      lock: spawnChild('lock', { id: 'lock' }),
      /** Stops `lock`, which ends the store's lock of the registration, or its wait for it. */
      release: stopChild('lock'),
      /** Tells `lock` to start the lease of the store's lock again, for a hold that a fill takes over. */
      renew: enqueueActions((args) => {
        if (args.context.shared) args.enqueue.sendTo('lock', { type: 'renew' })
      }),
      /** Counts the hold that a fill takes. */
      take: assign((args) => ({ holds: args.context.holds + 1 })),
    },
    actors: {
      /**
       * Takes the store's lock of the registration, and sends `lock.taken` once it holds it. An
       * instance on a shared store provides it with {@link locked}. Without a store, the hold
       * waits for no lock.
       */
      lock: fromCallback<EventObject>((args) => {
        args.sendBack({ type: 'lock.taken' })
      }),
    },
    delays: { signLimit, turnLimit },
    guards: {
      /** Whether the fill or the transaction of the event took the current hold. */
      current: (args) => {
        assertEvent(args.event, [
          'fill.done',
          'fill.refused',
          'fill.sent',
          'fill.supersede',
          'transaction.failed',
          'transaction.signed',
        ])
        return args.event.hold === args.context.holds
      },
      /** Whether the hold also takes the store's lock of the registration. */
      shared: (args) => args.context.shared,
    },
    types: {
      context: {} as hold.Context,
      events: {} as hold.Event,
      input: {} as hold.Input | undefined,
    },
  }).createMachine({
    context: (args) => ({ holds: 0, shared: args.input?.shared ?? false }),
    id: 'hold',
    initial: 'free',
    states: {
      filled: {
        after: { signLimit: { target: 'free' } },
        on: {
          'fill.refused': { guard: 'current', target: 'free' },
          registered: { target: 'free' },
          'transaction.signed': { guard: 'current', target: 'sending' },
        },
      },
      filling: {
        after: { turnLimit: { target: 'free' } },
        on: {
          'fill.done': { guard: 'current', target: 'filled' },
          'fill.refused': { guard: 'current', target: 'free' },
          'fill.sent': { guard: 'current', reenter: true, target: 'filling' },
          registered: { target: 'free' },
        },
      },
      free: {
        entry: 'release',
        on: {
          'fill.start': [
            { actions: 'take', guard: 'shared', target: 'locking' },
            { actions: 'take', target: 'filling' },
          ],
        },
      },
      locking: {
        // The fill starts only once it holds the lock, so it overlaps no live hold of another
        // process, also of one that took the lock after this wait started. The store ends the lock
        // of a stopped process, and a failed wait sends `lock.taken` too.
        entry: 'lock',
        on: {
          'fill.refused': { guard: 'current', target: 'free' },
          'lock.taken': { target: 'filling' },
          registered: { target: 'free' },
        },
      },
      sending: {
        after: { turnLimit: { target: 'free' } },
        on: {
          // The store's lock lasts, and a result of the earlier charge ends the new hold no more. The
          // new hold runs through all its stages, so the lease of the lock starts again.
          'fill.supersede': {
            actions: ['take', 'renew'],
            guard: 'current',
            target: 'filling',
          },
          registered: { target: 'free' },
          'transaction.failed': { guard: 'current', target: 'free' },
        },
      },
    },
  })

  export declare namespace hold {
    /** The machine's context. */
    type Context = {
      /** The count of holds that fills took, which names the current hold. */
      holds: number
      /** Whether each hold also takes the store's lock of the registration. */
      shared: boolean
    }

    /** The input of the machine. */
    type Input = {
      /** Whether each hold also takes the store's lock of the registration. Defaults to `false`. */
      shared?: boolean | undefined
    }

    /** An event of a hold. */
    type Event =
      | {
          /** The hold that the fill took, as `holds` counted it. */
          hold: number
          /** The node answered a fill that carries the authorization. */
          type: 'fill.done'
        }
      | {
          /** The hold that the fill took, as `holds` counted it. */
          hold: number
          /** The fill was refused or canceled before signing, so it sent no transaction. */
          type: 'fill.refused'
        }
      | {
          /** The hold that the fill took, as `holds` counted it. */
          hold: number
          /** The fill reaches the node only now, after a read of the mark, so its time starts again. */
          type: 'fill.sent'
        }
      | {
          /** A fill that carries the authorization started. */
          type: 'fill.start'
        }
      | {
          /** The hold of the earlier charge, as `holds` counted it. */
          hold: number
          /** A fill of the next charge of the same payment takes over the hold of a signed one. */
          type: 'fill.supersede'
        }
      | {
          /** The hold holds the store's lock of the registration. */
          type: 'lock.taken'
        }
      | {
          /** The chain registered the access key. */
          type: 'registered'
        }
      | {
          /** The hold that the transaction's fill took, as `holds` counted it. */
          hold: number
          /** The send of the transaction failed, or its receipt shows a failure. */
          type: 'transaction.failed'
        }
      | {
          /** The access key signed a transaction that carries the authorization. */
          /** The hold that the transaction's fill took, as `holds` counted it. */
          hold: number
          type: 'transaction.signed'
        }

    /** A running machine. */
    type Actor = ActorRefFrom<typeof hold>

    /** A snapshot of the machine. */
    type Snapshot = SnapshotFrom<typeof hold>
  }

  /**
   * Returns the actor that takes the lock `key` of `store` for a hold, and sends `lock.taken` once
   * it holds it. Its stop ends the lock, or aborts the wait for it, so the store polls no more. A
   * `renew` event starts the lease of the lock of a `local` store again. A
   * failed lock sends `lock.taken` too, so the fill starts without it, as on a store without
   * `lock`.
   */
  export function locked(store: Pick<Store, 'local' | 'lock'>, key: string) {
    return fromCallback<EventObject>((args) => {
      const controller = new AbortController()
      let end = () => {}
      const ended = new Promise<void>((resolve) => {
        end = resolve
      })
      let renew: ((lease: number) => boolean) | undefined
      args.receive((event) => {
        if (event.type === 'renew') renew?.(holdLimit)
      })
      const take = () => {
        if (!controller.signal.aborted) args.sendBack({ type: 'lock.taken' })
      }
      // The store's method runs with the store as `this`, and a synchronous throw rejects.
      Promise.resolve()
        .then(() =>
          store.lock!(
            key,
            // Only the lock in memory of a `local` store passes a `renew`. The others renew their own.
            async (_check, renewLease?: (lease: number) => boolean) => {
              renew = renewLease
              take()
              await ended
            },
            {
              ...(store.local && { lease: holdLimit }),
              signal: controller.signal,
            },
          ),
        )
        .catch(take)
      return () => {
        end()
        controller.abort()
      }
    })
  }

  /**
   * Returns the hold's transaction name. Viem keeps a requested nonce on an unsigned fill, and the
   * requested nonce key if the fill names none, but rejects a nonce mismatch if a fee payer signed
   * the fill.
   */
  export function fillName(name: string, options: fillName.Options) {
    const { request, transaction } = options
    if (transaction.feePayerSignature || request.nonce === undefined)
      return nonceName(name, transaction)
    return nonceName(name, {
      ...transaction,
      nonce: request.nonce,
      nonceKey: transaction.nonceKey ?? request.nonceKey,
    })
  }

  export declare namespace fillName {
    type Options = {
      /** The transaction before the node fills it. */
      request: Nonced
      /** The transaction that the node returned. */
      transaction: Nonced & { feePayerSignature?: unknown }
    }
  }

  /** Returns whether no transaction holds the registration, so a fill that carries it starts. */
  export function free(snapshot: hold.Snapshot) {
    return snapshot.matches('free')
  }

  /**
   * The machine of one screen of a retry, which each call that the screen resolves waits on. The
   * screen shows in `open`, and an exit from `open` stops `show`, whose signal closes the screen. A
   * call without a signal never leaves, so its screen stays open until it settles.
   *
   * | State       | The screen                                                  |
   * | ----------- | ----------------------------------------------------------- |
   * | `abandoned` | Closed, since each call that waited on it left              |
   * | `open`      | Shows for the calls that wait on it                         |
   * | `rejected`  | Rejected with `context.error`, such as at the user's close  |
   * | `resolved`  | Resolved, so each call that waits on it sends again         |
   */
  export const screen = setup({
    actions: {
      /** Records the error of the screen. */
      fail: assign((_, params: { error: unknown }) => ({
        error: params.error,
      })),
      /** Counts a call that waits on the screen. */
      join: assign((args) => ({ waits: args.context.waits + 1 })),
      /** Counts a call that left the screen. */
      leave: assign((args) => ({ waits: args.context.waits - 1 })),
    },
    actors: {
      /**
       * Shows the screen, and resolves once a call can send again. Its `signal` closes the screen.
       * The plugin's joined fix provides it.
       */
      show: fromPromise<void>(() => Promise.resolve()),
    },
    guards: {
      /** Whether the call that leaves is the last one that waits. */
      last: (args) => args.context.waits === 1,
    },
    types: {
      context: {} as screen.Context,
      events: {} as screen.Event,
    },
  }).createMachine({
    context: { error: undefined, waits: 0 },
    id: 'screen',
    initial: 'open',
    states: {
      abandoned: { type: 'final' },
      open: {
        invoke: {
          id: 'show',
          onDone: { target: 'resolved' },
          onError: {
            actions: {
              params: (args) => ({ error: args.event.error }),
              type: 'fail',
            },
            target: 'rejected',
          },
          src: 'show',
        },
        on: {
          'call.join': { actions: 'join' },
          'call.leave': [
            { actions: 'leave', guard: 'last', target: 'abandoned' },
            { actions: 'leave' },
          ],
        },
      },
      rejected: { type: 'final' },
      resolved: { type: 'final' },
    },
  })

  export declare namespace screen {
    /** The machine's context. */
    type Context = {
      /** The error that the screen rejected with. `undefined` before a rejection. */
      error: unknown
      /** The count of calls that wait on the screen. */
      waits: number
    }

    /** An event of a screen. */
    type Event =
      | {
          /** A call started its wait on the screen. */
          type: 'call.join'
        }
      | {
          /** The signal of a call that waits on the screen aborted. */
          type: 'call.leave'
        }

    /** A running machine. */
    type Actor = ActorRefFrom<typeof screen>

    /** A snapshot of the machine. */
    type Snapshot = SnapshotFrom<typeof screen>
  }

  /** Returns whether the screen resolved, so a call that waits on it sends again. */
  export function resolved(snapshot: screen.Snapshot) {
    return snapshot.matches('resolved')
  }

  /** Returns whether the screen closed: it resolved, it rejected, or each call left it. */
  export function settled(snapshot: screen.Snapshot) {
    return !snapshot.matches('open')
  }
}
