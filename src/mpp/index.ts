/**
 * The entry for MPP: `mpp`, a plugin that adds `accounts.fetch` and `accounts.mpp`, which pay the
 * 402 challenges of Machine Payments Protocol (MPP) endpoints with the session's access key,
 * through mppx.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { mpp } from 'accounts/mpp'
 * import { dialog } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({ accessKey, plugins: [dialog(), mpp()] })
 *
 * await accounts.dialog.signIn()
 * const response = await accounts.fetch('https://api.example.com/fortune')
 * ```
 * @module
 */
import {
  Challenge,
  Credential,
  Expires,
  Mcp as PaymentMcp,
  Receipt,
} from 'mppx'
import { Mppx, Transport as MppxTransport, tempo } from 'mppx/client'
import * as TempoId from 'mppx/extensions/identity/tempo'
import { McpClient } from 'mppx/mcp/client'
import { Address, Base64, Hash, Hex } from 'ox'
import { KeyAuthorization, TempoAddress, TxEnvelopeTempo } from 'ox/tempo'
import type {
  Chain,
  Client,
  RpcTransactionReceipt,
  TransactionReceipt,
  Transport,
} from 'viem'
import {
  BaseError,
  createClient,
  custom,
  formatUnits,
  parseUnits,
  UnknownRpcError,
} from 'viem'
import {
  getBlockNumber,
  getContractEvents,
  getTransactionReceipt,
} from 'viem/actions'
import { tempoModerato } from 'viem/chains'
import {
  Abis,
  type Account,
  Actions,
  Addresses,
  ExecutionError,
} from 'viem/tempo'
import * as AccountActions from '../actions/account.js'
import * as Guest from '../actions/guest.js'
import * as AccessKey from '../internal/AccessKey.js'
import * as Api from '../internal/Api.js'
import * as FeeAllowance from '../internal/FeeAllowance.js'
import * as Charge from '../internal/mpp/Charge.js'
import * as Deposit from '../internal/mpp/Deposit.js'
import * as Init from '../internal/mpp/Init.js'
import * as Payer from '../internal/mpp/Payer.js'
import * as DefaultStore from '../internal/DefaultStore.js'
import * as PaymentSession from '../internal/mpp/PaymentSession.js'
import * as SessionManager from '../internal/mpp/SessionManager.js'
import { attach, settings } from '../internal/ViemSettings.js'
import * as Signal from '../internal/Signal.js'
import * as Retry from '../internal/viem/Retry.js'
import * as Token from '../internal/viem/Token.js'
import * as Accounts from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import { RetryClosedError, viem } from '../plugins/viem.js'
import * as Session from '../Session.js'

/**
 * The Tempo Account holds less of a token than a payment costs.
 *
 * A charge throws it for the node's refusal of its transaction for the balance, with the refusal as
 * `cause`. It throws it only where no deposit page or device code resolves the refusal, such as on a
 * backend.
 *
 * A subscription throws it for the balance that the payer reads before the dialog. It throws it only
 * for a request that already sent a credential of another payment. That request cannot send again
 * after the deposit page. On a page, the payer shows the deposit page first, then sends the request
 * again.
 */
export class BalanceError extends Error {
  override readonly name = 'mpp.BalanceError'
  /** The amount that the account lacks, in the units of the token. */
  readonly amount: string
  /** The token's address. */
  readonly token: Address.Address

  constructor(options: BalanceError.Options) {
    super(
      `The Tempo Account holds ${options.amount} less of the token ${options.token} than the payment costs. Deposit ${options.amount} of the token.`,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.amount = options.amount
    this.token = options.token
  }
}

export declare namespace BalanceError {
  type Options = {
    /**
     * The amount that the account lacks, in the units of the token. For a charge with splits, the
     * amount that the whole charge lacks.
     */
    amount: string
    /** The node's refusal of the charge. Absent for a subscription's balance read. */
    cause?: unknown
    /** The token's address. */
    token: Address.Address
  }
}

/**
 * A challenge names another chain than the payer's, so the payer signs nothing and no dialog opens:
 * a session or subscription challenge on another chain, or a 402 response or MCP tool whose every Tempo
 * charge is on another chain. The payer's chain is the chain of the session's access key, or the instance's
 * chain for a named `account`. Without a chain, charge and subscription challenges name Tempo
 * testnet. Session challenges and the charges of an MCP tool use the payer chain.
 */
export class ChainError extends Error {
  override readonly name = 'mpp.ChainError'

  constructor(options: ChainError.Options) {
    const { chainId, intent = 'subscription', requested } = options
    super(
      intent === 'session'
        ? `The session is on chain ${requested}, but the payer acts on chain ${chainId}. Use a session on chain ${chainId}.`
        : intent === 'charge'
          ? `The charge is on chain ${requested}, but the payer acts on chain ${chainId}. Pay on chain ${chainId}.`
          : `The subscription is on chain ${requested}, but the payer acts on chain ${chainId}. Subscribe on chain ${chainId}.`,
    )
  }
}

export declare namespace ChainError {
  type Options = {
    /** The payer's chain: the session's access key's, or the instance's for a named `account`. */
    chainId: number
    /** The intent of the challenge. Defaults to `'subscription'`. */
    intent?: 'charge' | 'session' | 'subscription' | undefined
    /** The chain that the challenge names. */
    requested: number
  }
}

/**
 * A configurable Tempo Account approved a subscription. mppx verifies only a primitive signature of
 * the key authorization, so the payer sends no credential. The merchant never receives the key
 * authorization, so its access key cannot charge.
 */
export class ConfigurableAccountError extends Error {
  override readonly name = 'mpp.ConfigurableAccountError'

  constructor() {
    super(
      'The subscription needs a primitive signature, but a configurable Tempo Account signed it. Subscribe with an account that is not configurable.',
    )
  }
}

/**
 * A charge is outside the access key's signed limits, in a token that they do not name or above the
 * whole limit of its token, and the chain's limits refuse it too, so the payer signs nothing. A
 * limit whose token no scope calls, such as the fee allowance that `Permissions.resolve` returns as
 * `fees`, pays only network fees, so its token counts as one that the limits do not name. Only such
 * a charge reads the chain's limits, since `updateLimit` can raise them.
 * In a browser, Tempo ID's payment page pays such a charge of the instance's session, so only a
 * charge that the page does not pay throws it. Its `amount` and `token` name the charge that a new
 * access key pays, such as for a sign-in with `permissions`. If the token also pays network fees,
 * the new limit covers `amount` and the fees. `limit` describes only the current access key.
 *
 * A session manager throws it for the deposit of its channel, once the chain refuses the deposit for
 * the access key's limit. Its `amount` and `token` then name the deposit.
 */
export class LimitError extends Error {
  override readonly name = 'mpp.LimitError'
  /** The amount of the charge or the deposit, in the units of its token. */
  readonly amount: string
  /**
   * The access key's limit of the token that is left, in its units. Absent if the access key holds
   * no limit of the token that a charge spends: the signed limits do not name the token, its signed
   * limit pays only network fees, or `updateLimit` raised a limit that the access key spent.
   */
  readonly limit: string | undefined
  /** The token of the charge or the deposit. */
  readonly token: Address.Address

  constructor(options: LimitError.Options) {
    const payment = options.intent === 'session' ? 'deposit' : 'charge'
    super(
      options.limit === undefined
        ? `The ${payment} is in token ${options.token}, of which the access key holds no limit that a ${payment} spends. Sign in with an access key whose limits name the token.`
        : `The ${payment} of ${options.amount} exceeds the access key's limit of ${options.limit} left for token ${options.token}. Sign in with an access key whose limit covers the ${payment}.`,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.amount = options.amount
    this.limit = options.limit
    this.token = options.token
  }
}

export declare namespace LimitError {
  type Options = {
    /** The amount of the charge or the deposit, in the units of its token. */
    amount: string
    /** The chain's refusal of the payment. Absent for a charge that the payer refuses before it signs. */
    cause?: unknown
    /** The intent of the challenge. Defaults to `'charge'`. */
    intent?: 'charge' | 'session' | undefined
    /**
     * The access key's limit of the token that is left, in its units. Absent if the access key holds
     * no limit of the token that a charge spends: the signed limits do not name the token, its signed
     * limit pays only network fees, or `updateLimit` raised a limit that the access key spent.
     */
    limit?: string | undefined
    /** The token of the charge or the deposit. */
    token: Address.Address
  }
}

/** A charge costs more than `maxAmount`, so the payer signs nothing. */
export class MaxAmountError extends Error {
  override readonly name = 'mpp.MaxAmountError'

  constructor(options: MaxAmountError.Options) {
    super(
      `The charge of ${options.amount} exceeds the \`maxAmount\` of ${options.maxAmount}. Raise \`maxAmount\` to pay it.`,
    )
  }
}

export declare namespace MaxAmountError {
  type Options = {
    /** The charge's amount, in the units of its token. */
    amount: string
    /** The most that a charge may cost, in the units of its token. */
    maxAmount: string
  }
}

/** `maxAmount` is not a decimal amount of 0 or more, such as `''` or `'-1'`, so the payer sends nothing. */
export class MaxAmountInvalidError extends Error {
  override readonly name = 'mpp.MaxAmountInvalidError'

  constructor(options: MaxAmountInvalidError.Options) {
    super(
      `Invalid \`maxAmount\`: "${String(options.maxAmount)}" is not a decimal amount of 0 or more. Pass a decimal string, such as \`'0.1'\`.`,
    )
  }
}

export declare namespace MaxAmountInvalidError {
  type Options = {
    /** The most that a charge may cost, as the payer received it. */
    maxAmount: string
  }
}

/** `maxAmount` names a fraction finer than a TIP-20 token's 6 decimals, so the payer sends nothing. */
export class MaxAmountPrecisionError extends Error {
  override readonly name = 'mpp.MaxAmountPrecisionError'

  constructor(options: MaxAmountPrecisionError.Options) {
    super(
      `Invalid \`maxAmount\`: ${options.maxAmount} has more than 6 decimals. Round it to 6 decimals.`,
    )
  }
}

export declare namespace MaxAmountPrecisionError {
  type Options = {
    /** The most that a charge may cost, as the payer received it. */
    maxAmount: string
  }
}

/**
 * A charge of a guest session has no `maxAmount`, so the payer signs nothing. The guest account's key
 * pair signs as the root account, with no access key limits, so only `maxAmount` bounds a charge. A
 * proof spends nothing, and needs none.
 */
export class MaxAmountRequiredError extends Error {
  override readonly name = 'mpp.MaxAmountRequiredError'

  constructor() {
    super(
      "Missing `maxAmount`: a guest account has no access key limits, so a charge needs a bound. Pass `maxAmount` to the payer, such as `accounts.mpp({ maxAmount: '1' })`.",
    )
  }
}

/** `maxDeposit` is not a decimal amount above 0, such as `''` or `'0'`, so the manager opens no channel. */
export class MaxDepositInvalidError extends Error {
  override readonly name = 'mpp.MaxDepositInvalidError'

  constructor(options: MaxDepositInvalidError.Options) {
    super(
      `Invalid \`maxDeposit\`: "${String(options.maxDeposit)}" is not a decimal amount above 0 with at most 6 decimals. Pass a decimal string, such as \`'1'\`.`,
    )
  }
}

export declare namespace MaxDepositInvalidError {
  type Options = {
    /** The most that a channel holds, as the payer received it. */
    maxDeposit: string
  }
}

/**
 * A session manager of a guest session has no `maxDeposit`, so it opens no channel. The guest
 * account's key pair signs as the root account, with no access key limits, so only `maxDeposit`
 * bounds the deposit that a channel holds.
 */
export class MaxDepositRequiredError extends Error {
  override readonly name = 'mpp.MaxDepositRequiredError'

  constructor() {
    super(
      "Missing `maxDeposit`: a guest account has no access key limits, so a channel needs a bound. Pass `maxDeposit` to the payer, such as `accounts.mpp({ maxDeposit: '1' })`.",
    )
  }
}

/**
 * A payer of a named `account` holds no access key, so it pays only subscriptions, which Tempo ID's
 * dialog approves in a page. Its `session()`, and its `fetch` outside a browser, throw before any
 * request.
 */
export class SubscriptionOnlyError extends Error {
  override readonly name = 'mpp.SubscriptionOnlyError'

  constructor() {
    super(
      'The payer names a Tempo Account without a session, so it pays only subscriptions, in a page. Pay charges and sessions with a session, and subscriptions from a page.',
    )
  }
}

/**
 * The property of a request's `init` whose callback the payer runs before the request sends a
 * credential. mppx names no request in `onChallenge`, and passes a copy of `init` to its events.
 */
const credentialCreated = Symbol('credentialCreated')

/**
 * The property of a request's `init` that holds its charge's turn, which the payer takes once the
 * challenge arrives. mppx passes a copy of `init` to its events.
 */
const turnOf = Symbol('turn')

/**
 * The property of a {@link LimitError} of the chain's refusal whose read found the access key on the
 * chain with part of the charge token's limit spent. It holds the access key's address, so the retry
 * reads the chain no more for that access key.
 */
const limitSpent = Symbol('limitSpent')

/**
 * The number of blocks, up to the latest one that the charge reads, whose logs a charge reads for
 * another transaction's registration of its access key. That registration lands during the charge,
 * after the fill found no registration, so the window spans minutes beyond the charge's 25 second
 * validity. The log read ends at its node's own latest block, which can be above the height that the
 * charge read, so the window leaves 100 blocks of a provider's cap of 1,000 to the blocks above it.
 */
const registrationBlocks = 900n

/**
 * The property of a request's `init` that marks its second send, after the chain refused the key
 * authorization of the first send for good. Each request sends once more at most.
 */
const resent = Symbol('resent')

/** The property of an mppx fetch wrapper that holds its identity provers. */
const provers = Symbol.for('mppx.fetch.identity')

/** The symbol of mppx's fetch wrapper, which names the fetch it wraps. */
const wrapper = Symbol.for('mppx.fetch.wrapper')

/** A challenge of one request of a payer, which its `onChallenge` reads. */
type Challenged = {
  /** The request whose registration turn covers this credential. */
  call: Turn
  /** The credential of the challenge's charge, once the access key creates one. */
  credential?: Promise<string> | undefined
  /**
   * Whether the payer's account signs the latest payment of the challenge. An endpoint can send one
   * challenge again, and the payment page can pay it then.
   */
  keyed?: boolean | undefined
  /** The signal of the request. Absent for a request without one. */
  signal: AbortSignal | undefined
}

/** A charge that the payer signs, which `charged` reads from its challenge. */
type Charged = {
  /** The charge's whole amount, in the token's base units. */
  amount: bigint
  /** The charge's currency. */
  token: Address.Address
  /**
   * The amount of each transfer, in the order of the transaction's calls: the recipient's, then
   * each split's.
   */
  transfers: readonly bigint[]
}

/** The turn of one request of a payer, which `viem.Registrations['turn']` returns. */
type Turn = {
  /** The body of the request's `init`, which the paid retry sends again. Absent without one. */
  body?: unknown
  /**
   * The challenges of the request, by their serialized form. A retry of the same challenge reuses
   * its credential, as mppx's own credential does. A challenge of the same ID with another field,
   * such as another amount, receives a new credential.
   */
  challenges?: Map<string, Challenged> | undefined
  /**
   * The amount, token, and transfers of the latest charge that the payer signs. Absent before one.
   */
  charge?: Charged | undefined
  /** The latest credential that the request sent. Absent before its signature. */
  credential?: string | undefined
  /**
   * The number of credentials that the request sent. An endpoint can answer several 402 responses
   * in turn, and an earlier payment can settle before a later one fails.
   */
  credentials?: number | undefined
  /** Ends the turn. Absent before the charge's challenge, and once the chain holds the access key. */
  end?: (() => void) | undefined
  /**
   * The offers of the request's latest 402 response while mppx selects none of them. Absent
   * once mppx selects one, such as a subscription.
   */
  offers?: readonly Challenge.Challenge[] | undefined
  /** Whether the request sent a credential, whose transaction can land after a failed request. */
  sent?: boolean | undefined
  /**
   * Whether the payer's account signed the latest credential, or the transaction that it names by its
   * hash. Tempo ID's payment page signs the transaction of its own credential.
   */
  signed?: boolean | undefined
}

/**
 * Returns the plugin of MPP payments, from `accounts/mpp`, which adds `accounts.fetch` and
 * `accounts.mpp`. They pay the 402 challenges of Machine Payments Protocol (MPP) endpoints through
 * [mppx](https://github.com/wevm/mppx). The access key of the instance's session signs every
 * charge, proof, and voucher, so none reaches the account's owner. Each member reads the instance's
 * session at each payment, and `fetch` loads the stored session first, such as after a reload.
 * An abort rejects the request even during the first session read. Other calls still await that read.
 *
 * - `accounts.fetch`: `fetch` that pays each charge an endpoint challenges for, with the access key
 *   of the instance's session, and in a browser each subscription.
 * - `accounts.mpp.session()`: A session manager, which pays each request of a channel with a
 *   voucher.
 * - `accounts.mpp({ … })`: A payer with overrides, such as a `maxAmount`, a named `account`, or a
 *   fixed `session`, whose access key pays, such as one that `accounts.backend.get` returns.
 * - `accounts.mpp().mcp(client)`: A caller of an MCP server's tools, which pays each tool's charge
 *   in the JSON-RPC messages, through an MCP SDK client.
 *
 * In a browser, `accounts.fetch` also pays an MPP subscription, the exception to the access key's
 * signature. The user approves the merchant's access key once in Tempo ID's dialog, and the
 * merchant charges each period with it. The session's own access key stays unchanged. A page
 * without a session, whose backend holds the user's session, pays a subscription with
 * `accounts.mpp({ account })`, for the account that its backend names.
 *
 * The plugin reads the chain and transport of each chain ID from the `viem` plugin. Without a
 * `viem` plugin in `plugins`, it uses a `viem` plugin of its own, with Tempo's chains and their own
 * RPC. `mppx` is a peer dependency of `accounts`, so an app installs it beside the package.
 *
 * Every instance holds the plugin. An instance without it in `plugins` receives it with its default
 * options, and loads its module at the first payment. An app passes `mpp()` only to set its options.
 *
 * The plugin shares the `viem` plugin's record of the access keys that the chain registered, which
 * the instance's `store` keeps across runs. A charge that registers an access key adds it to the
 * record, also when the endpoint broadcasts the transaction. Later charges and transactions of that
 * access key attach no key authorization, which the chain refuses, so each sends one RPC request in
 * `pull` mode. This holds in a new instance on the same `store`, such as a new run of a CLI on
 * `Store.file`.
 * Concurrent charges of one instance for an access key that the chain does not hold attach its key
 * authorization once: each later charge waits until the earlier one settles, then signs without it. A turn lasts
 * at most 5 seconds, then one waiting charge takes it, so an endpoint that stalls blocks no other
 * charge for longer. An endpoint can settle a charge whose response then fails or is lost. The payer
 * then reads the access key on the chain, so the next charge waits for no turn if the chain holds it. Instances on one `store` with `lock`, such as the processes of a server on
 * `Store.redis` or the instances of its requests on one `Store.memory`, take one turn through the
 * `viem` plugin's hold of the store's lock. If another instance registers the access key first, the
 * endpoint refuses the charge. The payer then reads the chain, and sends the request once more
 * without the key authorization.
 *
 * On a page, a payment that fails for a low balance shows Tempo ID's deposit page in a frame, and
 * pays again once a deposit arrives, as `retry` describes. A charge also signs in for a new access
 * key after a spent limit, or for an access key that the chain does not hold. Outside a page, a
 * charge of an instance whose `device` plugin has `onCode` retries a low balance and a spent limit
 * through a device code.
 *
 * In a browser, Tempo ID's payment page pays a charge of the instance's session that no access key
 * pays: a charge of a session whose access keys sign no transaction here, or a charge outside the
 * access key's limits. The user approves the charge's transfer on the page, Tempo ID's sponsor pays
 * the fee, and the credential names the transaction's hash, as mppx's `push` mode does. The page
 * sends one transfer, so a charge of zero, a charge with splits, and a charge of an endpoint or a
 * payer that permits only `pull` need the access key.
 *
 * @throws {TypeError} For an entry of `identity.scope` that is no URL, or one with a path, a query, or
 *   a fragment. Name its origin, such as `https://api.example.com`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { mpp } from 'accounts/mpp'
 * import { dialog } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({ accessKey, plugins: [dialog(), mpp()] })
 *
 * await accounts.dialog.signIn()
 * const response = await accounts.fetch('https://api.example.com/fortune')
 *
 * // A page whose backend holds the session.
 * await accounts.mpp({ account }).fetch('/api/subscription')
 *
 * // A payer of a fixed session, which sorts the offers by the account's balances.
 * await accounts
 *   .mpp({
 *     orderChallenges: async (candidates) => {
 *       const balances = await balancesOf(connection.accessKey.account)
 *       return [...candidates].sort(
 *         (a, b) => rank(b.challenge, balances) - rank(a.challenge, balances),
 *       )
 *     },
 *     session: connection,
 *   })
 *   .fetch(url)
 * ```
 */
export function mpp(options: mpp.Options = {}) {
  const { fetch } = options
  const scope = options.identity && origins(options.identity.scope)
  // The context of each instance, by its configuration, since an app can pass one plugin to
  // several instances.
  const contexts = new WeakMap<Accounts.Config, Plugin.Context>()

  return Plugin.from({
    extend(instance: Accounts.Accounts) {
      const context = contexts.get(instance.config)!
      const held = (instance as unknown as { viem?: viem.Namespace }).viem
      const namespace = held ?? (viem().actions!(context) as viem.Namespace)
      // Attach the instance's session and device hooks whether mpp built the namespace or another
      // plugin (wagmi, relay) added a partial one without extending with the full instance.
      const wire = (
        namespace as unknown as {
          [attach]?: (instance: Accounts.Accounts) => void
        }
      )[attach]
      wire?.(instance)
      // The registrations of the viem plugin, which its store keeps, so a charge after an earlier
      // run's charge or transfer attaches no key authorization, which the chain refuses.
      const {
        chain: chainOf,
        registrations,
        retry,
        transport,
      } = namespace[settings as never] as unknown as viem.Settings
      // A client without an account reads the chain and broadcasts. The access key signs. The
      // clients of a fixed session, whose relay route receives no access token, have keys of their own.
      const clients = new Map<string, Client<Transport, Chain>>()
      const requestClients = new WeakMap<AbortSignal, typeof clients>()
      // The deposits of the session managers' transactions that the node refused.
      const deposits = Deposit.create()
      // The reverted receipts of the transactions that a client sent itself, such as in `push` mode,
      // until a failed charge reads them.
      const reverts: Reverts = new Map()
      // The payers of each access key, one for each setting of the charges.
      const payers = new WeakMap<AccessKey.AccessKey, Map<string, mpp.Payer>>()
      // The node's refusal of a charge of each access key that the chain holds revoked, with the
      // access key, by its Tempo Account, ID, and chain. A revoked access key never registers
      // again. An expired access key refuses each charge before the read, so its entry goes.
      const revocations = new Map<
        string,
        { accessKey: AccessKey.AccessKey; error: Error }
      >()
      // The changes that ended the instance's session, or replaced it with one of another user,
      // Tempo Account, or start of a guest session. One subscription per instance holds it, so a
      // discarded manager holds none.
      let ends = 0
      // The DPoP nonce of each origin of `identity.scope` that refused a proof with
      // `use_dpop_nonce` (RFC 9449 §9), so each later proof to it holds the current nonce.
      const nonces = new Map<string, string>()
      // The requests of the prover that can go again, each with the read of the access token and
      // the ID token of its resend. mppx resends a refused request once, so the wrapper below
      // sends a DPoP request again at a `use_dpop_nonce` refusal, as `session.fetch` does, and a
      // request with adopted tokens at a refusal of them. The resend of mppx stays for a refusal of
      // the access token.
      const resends = new WeakMap<
        Request,
        () => Promise<
          { accessToken: string; idToken: string | undefined } | undefined
        >
      >()
      // When each request of the prover read its access token, in milliseconds since the epoch, for
      // the refresh after a refusal of it. A resend of the wrapper records its own read.
      const requested = new WeakMap<Request, number>()
      // The requests of the prover that the wrapper sent again, so mppx sends none of them again
      // at another `use_dpop_nonce` refusal.
      const nonceResent = new WeakSet<Request>()
      // Whether the latest refresh of the instance after a refusal adopted `token`, which Tempo ID
      // did not issue since the refusal. A refusal of it refreshes once more, as in
      // `session.fetch`, so a Tempo ID session that ended elsewhere ends this session too.
      const adopts = (token: string | undefined) =>
        token !== undefined && token === context.session.adoption()
      // The requests of the prover that the wrapper sent again after a refusal of adopted
      // tokens, so mppx sends none of them again.
      const adoptionResent = new WeakSet<Request>()
      // After a `use_dpop_nonce` refusal, each `DPoP-Nonce` header of the API names the nonce of
      // the next proof (RFC 9449 §8.2), also on a success, as `session.fetch` reads it.
      // mppx unwraps a payment-aware fetch, which would pay a 402 with its own signer, so this
      // wrapper unwraps it too, at each request, as it reads `globalThis.fetch`.
      const fetch_identity = scope
        ? async function identity(
            input: RequestInfo | URL,
            init?: RequestInit,
          ): Promise<Response> {
            const request = input instanceof Request ? input : undefined
            // An `init` with headers or a body replaces those of the request, so only a request
            // without them goes again. Only a DPoP request, or a request with adopted tokens, can go
            // again, so the wrapper copies no other body.
            const adopted = adopts(
              request?.headers.get('Authorization')?.split(' ')[1],
            )
            let copy =
              request &&
              resends.has(request) &&
              (adopted || proves(request.headers)) &&
              !init?.body &&
              !init?.headers
                ? (request.clone() as Request)
                : undefined
            // The clone of whatwg-fetch, React Native's `Request`, reads the body of the request when
            // it is empty, so the copy goes out instead, and one without a body can go again.
            let sent: RequestInfo | URL = input
            if (copy && request!.bodyUsed) {
              sent = copy
              copy = new Request(copy.url, {
                credentials: copy.credentials,
                headers: copy.headers,
                method: copy.method,
                mode: copy.mode,
                redirect: copy.redirect,
                signal: copy.signal,
              })
            }
            const response = await unwrap(fetch ?? globalThis.fetch)(sent, init)
            const headers = new Headers(init?.headers ?? request?.headers)
            // A refusal of adopted tokens refreshes once more with `last`, as in
            // `session.fetch`, so a refused refresh token ends the session, and the call returns
            // the refusal. mppx sends a request again once only, so the wrapper sends it again with
            // the new access token.
            const renew = async () => {
              const refusedToken = headers.get('Authorization')?.split(' ')[1]
              const requestedAt = request && requested.get(request)
              if (
                !copy ||
                paid(copy) ||
                !refusedToken ||
                !(adopted || adopts(refusedToken)) ||
                requestedAt === undefined
              )
                return response
              const { signal } = request!
              // An abort during the read of the response starts no refresh, and the caller gets
              // the response, as from the hook of mppx.
              const refused = await Signal.abortable(
                Api.refusesToken(response),
                { signal },
              ).catch(() => false)
              if (!refused) return response
              // If another call replaced the refused token already, the resend sends its token, and
              // the refresh never rotates the refresh token of a later session, such as of a
              // sign-in of another user.
              if (context.session.get()?.accessToken === refusedToken) {
                const recovered = await Signal.abortable(
                  context.session
                    .recover({ last: true, refusedToken, requestedAt })
                    .then(
                      () => true,
                      () => false,
                    ),
                  { signal },
                ).catch((error: unknown) => {
                  response.body?.cancel().catch(() => {})
                  throw error
                })
                if (!recovered) return response
              }
              // The resend reads the session's current tokens, as the prover does, so it never
              // sends the tokens of another user that signed in during the refresh.
              const latest = await resends.get(request!)!().catch(
                () => undefined,
              )
              if (!latest || latest.accessToken === refusedToken)
                return response
              if (signal.aborted) {
                response.body?.cancel().catch(() => {})
                throw Signal.aborted(signal)
              }
              adoptionResent.add(request!)
              response.body?.cancel().catch(() => {})
              const resent = new Headers(copy.headers)
              // The proof of the refused token proves nothing for a token that no DPoP key binds.
              resent.delete('dpop')
              const tokenHeaders = await Api.tokenHeaders(instance.config, {
                accessToken: latest.accessToken,
                method: copy.method,
                nonce: nonces.get(new URL(copy.url).origin),
                url: copy.url,
              })
              for (const [key, value] of Object.entries(tokenHeaders))
                resent.set(key, value)
              if (latest.idToken)
                resent.set(TempoId.Constants.idTokenHeader, latest.idToken)
              else resent.delete(TempoId.Constants.idTokenHeader)
              return identity(new Request(copy, { headers: resent }), init)
            }
            const next = response.headers.get('dpop-nonce')
            if (!next || !proves(headers)) return await renew()
            // The read of the origin never rejects a response that the API returned. The getter of
            // `location` throws in Deno without `--location`.
            let origin: string
            try {
              origin = new URL(request?.url ?? String(input), Api.page()).origin
            } catch {
              return response
            }
            const nonce = Api.dpopNonce(response)
            if (nonces.has(origin) || nonce !== undefined)
              nonces.set(origin, next)
            if (!copy || nonce === undefined || nonceResent.has(request!))
              return await renew()
            // An answer to a JSON-RPC call can hold a new challenge without a 402, which mppx pays.
            const charged = paid(copy)
            if (charged && (await rpc(copy))) return response
            // The resend reads the session's current tokens, as the prover does: an ended session
            // throws, and a session of another user returns the refusal. A throw cancels the body of
            // the refusal, which no caller receives.
            const release = (error: unknown): never => {
              response.body?.cancel().catch(() => {})
              throw error
            }
            const latest = await resends.get(request!)!().catch(release)
            if (!latest) return response
            // A refusal of the resend refreshes against the read of its own token.
            const readAt = Date.now()
            requested.set(request!, readAt)
            nonceResent.add(request!)
            // The resend holds a new proof with the nonce, and goes out once more at most. The cancel
            // goes unawaited, since a tee of the body that the app's fetch keeps unread holds it open.
            // The refusal of a paid request stays readable until the answer of its resend.
            if (!charged) response.body?.cancel().catch(() => {})
            const resent = new Headers(copy.headers)
            // The proof of the refused token proves nothing for a token that no DPoP key binds.
            resent.delete('dpop')
            const tokenHeaders = await Api.tokenHeaders(instance.config, {
              accessToken: latest.accessToken,
              method: copy.method,
              nonce,
              url: copy.url,
            }).catch(release)
            for (const [key, value] of Object.entries(tokenHeaders))
              resent.set(key, value)
            if (latest.idToken)
              resent.set(TempoId.Constants.idTokenHeader, latest.idToken)
            else resent.delete(TempoId.Constants.idTokenHeader)
            // One request holds the headers of the resend, with no `init` headers over it, so an edit
            // of the transport to the request it receives holds on the resend too.
            const again = new Request(copy, { headers: resent })
            // A resend with adopted tokens refreshes once more at a refusal of them, as the request
            // does, and goes out with no other nonce.
            if (adopts(latest.accessToken)) {
              resends.set(again, resends.get(request!)!)
              requested.set(again, readAt)
              nonceResent.add(again)
            }
            const result = await identity(again, init).catch(release)
            if (adoptionResent.has(again)) adoptionResent.add(request!)
            // mppx pays a 402 with another credential, also one that answers a paid request. The
            // credential of this one can have paid already, such as with a transfer in `push` mode, so
            // the caller gets the refusal in place of a second payment.
            const unused = charged && result.status === 402 ? result : response
            unused.body?.cancel().catch(() => {})
            return unused === result ? response : result
          }
        : fetch
      instance.session.subscribe((next, before) => {
        if (!before || !Session.same(next, before)) ends++
        // A sign-out keeps the guest key pair, so another start of the guest session holds the same
        // guest account, with a later revision.
        else if (
          Session.guest(before) &&
          !Guest.active({ current: next, started: before })
        )
          ends++
      })

      /**
       * Returns the client of the chain of `chainId`, which the viem plugin resolves. With `token:
       * false`, the relay route receives no access token of the instance's session. Defaults to
       * `true`.
       */
      function getClient(
        parameters: {
          chainId?: number | undefined
          signal?: AbortSignal | undefined
          token?: boolean | undefined
        } = {},
      ) {
        const { signal, token = true } = parameters
        const chainId = parameters.chainId ?? instance.config.chainId
        const key = `${chainId}:${token}`
        const cache = signal
          ? (requestClients.get(signal) ??
            new Map<string, Client<Transport, Chain>>())
          : clients
        if (signal) requestClients.set(signal, cache)
        const existing = cache.get(key)
        if (existing) return existing
        const chain = chainOf(chainId)
        if (!chain)
          throw new Error(
            `Invalid chain: ${chainId} is not a Tempo chain, and the viem plugin's options name no \`chain\`. Return its definition as \`chain\`.`,
          )
        // The client is the chain's own, so its chain ID needs no `eth_chainId` request, which viem's
        // `signTransaction` otherwise sends before each charge.
        // The retry reads the mark of each refused send, so it retries only a payment that the node
        // did not take.
        const client = createClient({
          chain: settled(chain, registrations.payments),
          transport: retry.transport(
            deposits.transport(
              reverting(
                registrations.watch(
                  transport(chainId, { token }),
                  chainId,
                  signal,
                ),
                { reverts },
              ),
            ),
          ),
        }).extend(() => ({ getChainId: () => Promise.resolve(chain.id) }))
        cache.set(key, client)
        return client
      }

      /**
       * Returns the kinds of failure that a payer with `overrides` retries on the chain of
       * `chainId`: the viem plugin's `retry`, with the payer's `retry` over it, or `false` for none.
       */
      function retries(overrides: mpp.Overrides, chainId: number) {
        return retry.kinds(chainId, overrides.retry ?? options.retry)
      }

      /**
       * Returns whether a payer with `overrides` shows the deposit page for a balance below a
       * payment on the chain of `chainId`.
       */
      function funds(overrides: mpp.Overrides, chainId: number) {
        const enabled = retries(overrides, chainId)
        return enabled !== false && enabled.balance !== false
      }

      /**
       * Calls `send`, and after a failure that a screen of Tempo ID resolves, shows the screen, then
       * calls `send` again: the deposit page for a balance below a payment, and a sign-in for a new
       * access key for a spent limit or an access key that the chain does not hold. Each kind
       * retries once. A failure of a kind outside `options.kinds` rejects as it is.
       */
      function retried<value>(
        send: (adopt?: (session: Session.Any) => void) => Promise<value>,
        options: {
          /**
           * The access key that pays, for a payment that keeps its own, such as a session manager's.
           * Its Tempo Account receives a deposit, on its chain. Defaults to the session's active
           * access key at each payment.
           */
          accessKey?:
            | Pick<AccessKey.AccessKey, 'account' | 'chainId'>
            | undefined
          /** The kinds of failure that the payment can send again after. */
          kinds: readonly Retry.Kind[]
          overrides: mpp.Overrides
          /** Returns whether `send` can run again. Defaults to `true`. */
          replayable?: (() => boolean) | undefined
          /**
           * The signal of the payment's request. Its abort rejects the payment with its reason, and
           * closes a screen of the retry that no other call waits on, as the `retry` option's signal
           * does.
           */
          signal?: AbortSignal | undefined
        },
      ) {
        const { kinds, overrides, replayable = () => true } = options
        // A payer of a named account holds no session.
        const session = () =>
          overrides.account ? undefined : context.session.get()
        // The session that the first payment started with, whose user and Tempo Account each retry
        // pays for.
        const started = session()
        // The session that the latest payment started with, which its fix reads.
        let state = started
        // A fix adds an access key only on the payment's chain, so each retry pays on the same one.
        // A chain switch changes the session's active access key, not the one that a manager keeps.
        const accessKey = options.accessKey ?? state?.accessKey
        const chainId = accessKey
          ? Number(accessKey.chainId)
          : instance.config.chainId
        const enabled = retries(overrides, chainId)
        // Outside a page, a deposit signs in for a new access key, which a manager that keeps its
        // own access key does not pay with.
        if (
          enabled === false ||
          (options.accessKey && typeof document === 'undefined')
        )
          return send()
        const signals = [enabled.signal, options.signal].filter(
          (value) => value !== undefined,
        )
        const signal =
          signals.length > 1 ? AbortSignal.any(signals) : signals[0]

        return Retry.attempt(
          async () => {
            state = session()
            // A retry rebuilds its payer from the active access key. Only a manager keeps
            // its own access key across a chain switch and checks it separately.
            if (
              !options.accessKey &&
              started?.accessKey &&
              !Payer.active(state, started)
            )
              throw new Accounts.SignedOutError()
            // A limit refusal belongs to the access key that actually attempted the charge.
            return send((session) => {
              state = session
            })
          },
          {
            classify: (error) => {
              // A spent limit or a balance that the chain refused carries the chain's error, which a
              // page retries.
              const failure =
                shortfall(error) ??
                retry.classify(
                  (error instanceof BalanceError ||
                    error instanceof LimitError) &&
                    error.cause !== undefined
                    ? error.cause
                    : error,
                )
              if (!failure || !kinds.includes(failure.kind) || !replayable())
                return undefined
              // The read of the refusal found part of the limit spent, so the fix reads it no more.
              const spent =
                error instanceof LimitError
                  ? (error as LimitError & { [limitSpent]?: `0x${string}` })[
                      limitSpent
                    ]
                  : undefined
              if (failure.kind === 'limit' && spent)
                return { ...failure, spent }
              return failure
            },
            enabled: (kind) => enabled[kind] !== false,
            fix: async (failure, error) => {
              const address =
                overrides.account ??
                options.accessKey?.account ??
                state?.accessKey?.account
              // A payment without an account, such as one after a sign-out, shows no screen.
              if (!address) throw error
              try {
                return await retry.fix(failure, {
                  address,
                  chainId,
                  error,
                  signal,
                  state,
                })
              } catch (reason) {
                // A subscription's balance read predicts a charge that only the merchant decides,
                // such as none for a period that is already paid. So after a deposit page that the
                // user closes, the request sends again, and its subscription opens the dialog.
                if (!(shortfall(error) && reason instanceof RetryClosedError))
                  throw reason
              }
            },
            signal,
          },
        )
      }

      /**
       * Sends `transfer`, which pays a charge, through Tempo ID's payment page, from the session's
       * Tempo Account on the chain of `options.chainId`. The page resolves once the chain includes
       * the transaction, whose receipt the endpoint reads. An abort of `options.signal` closes the
       * page.
       */
      async function pay(
        transfer: Charge.Transfer,
        options: { chainId: number; signal: AbortSignal | undefined },
      ) {
        const { chainId, signal } = options
        const account = await Token.payer(context, { chainId })

        const { transaction } = await AccountActions.pay(instance.config, {
          account,
          amount: formatUnits(transfer.amount, 6),
          chainId,
          memo: transfer.memo,
          signal,
          to: transfer.to,
          token: transfer.token,
        })
        return { account, hash: transaction }
      }

      /**
       * Returns the amount that the Tempo Account of a subscription lacks for its first period, of
       * the first token whose balance is below its limit. Returns `undefined` for an account that
       * holds each amount, and for a failed read, which leaves the decision to the merchant.
       */
      async function lacking(parameters: mpp.Subscription) {
        const client = getClient({ chainId: parameters.chainId })
        const balances = await Promise.all(
          parameters.limits.map((entry) =>
            // A TIP-20 token holds 6 decimals, so the read asks for none.
            Actions.token.getBalance(client, {
              account: parameters.account,
              decimals: 6,
              token: entry.token,
            }),
          ),
        ).catch(() => undefined)
        if (!balances) return undefined
        for (const [index, entry] of parameters.limits.entries()) {
          const missing = Hex.toBigInt(entry.limit) - balances[index]!.amount
          if (missing > 0n)
            return { amount: formatUnits(missing, 6), token: entry.token }
        }
        return undefined
      }

      /**
       * Requests Tempo ID's signature of a subscription's access key, which the merchant holds, in
       * a dialog. The sign-in authorizes that access key only, so the instance's session keeps its
       * own. With `options.balance`, a balance below the first period, which a merchant charges at
       * the start of a subscription, throws `mpp.BalanceError` before the dialog opens, so the payer
       * shows the deposit page.
       */
      async function subscribe(
        parameters: mpp.Subscription,
        options: {
          /** Whether a balance below the subscription's first period rejects before the dialog. */
          balance: boolean
        },
      ): Promise<mpp.Subscription.ReturnType> {
        // The dialog loads from a chunk of its own, so a backend's bundle holds it only if it pays a
        // subscription, which only a page does. The balance read runs beside the load.
        const [Dialog, missing] = await Promise.all([
          import('../internal/DialogActionsLoader.js'),
          options.balance ? lacking(parameters) : undefined,
        ])
        if (missing) throw new BalanceError(missing)
        const authorization = await Dialog.signIn(context.config, {
          accessKey: {
            access: parameters.account,
            address: parameters.address,
            chainId: parameters.chainId,
            expiry: parameters.expiry,
            limits: parameters.limits.map((entry) => ({
              limit: Hex.toBigInt(entry.limit),
              period: entry.period,
              token: entry.token,
            })),
            scopes: parameters.scopes,
            type: parameters.keyType,
            witness: parameters.witness,
          },
          // mppx reads only the key authorization, so the request names no resource and asks for no
          // refresh token, which nothing would keep or revoke. Without a resource, the request asks
          // only for the scopes that need none, which the instance's scope always holds.
          resource: [],
          scope: 'openid email',
        })
        // mppx refuses a configurable signature with a generic error, so the payer names the fault.
        const { signature } = KeyAuthorization.fromRpc(
          authorization.accessKey.keyAuthorization,
        )
        if (signature?.type === 'configurable')
          throw new ConfigurableAccountError()
        return {
          keyAuthorization: authorization.accessKey.keyAuthorization,
          rootAddress: authorization.accessKey.account,
        }
      }

      /**
       * Returns the payer of the access key of `overrides.session`, or of the instance's session,
       * with the plugin's settings under `overrides`. With `signing.check`, the access key runs it
       * before each signature, and the payer is not cached. With `signing.balance` off, a
       * subscription reads no balance before its dialog. With `signing.page`, Tempo ID's payment page
       * pays a charge of the instance's session that no access key pays, in a page, and an abort of
       * `signing.signal` closes it. A payer with a signal is not cached. With `signing.resend` off, the
       * identity never resends a refused request, as for a streamed body. A function decides at each
       * send, as for a session manager, and needs `signing.check`, since no name holds it. The
       * identity sends only tokens of the user and the resource of `signing.initial`, the session that
       * the request or the session manager started with, which defaults to the instance's session.
       */
      /**
       * Returns the prover of the instance's session for `options.identity`, or `undefined` without
       * it. Each request reads the session's current tokens, and none once `ended` returns true, or
       * once they belong to another user or resource than `options.session`, with which the request
       * started. With `options.resend` off, the prover never resends a refused request. With a
       * function, which decides at each send, one prover of the two that return takes the request.
       */
      function prover(
        ended: () => boolean,
        options: {
          resend?: boolean | (() => boolean) | undefined
          session: Session.Any
        },
      ) {
        if (!scope) return undefined
        const { resend = true, session } = options
        const copies = typeof resend === 'function' ? resend : () => resend
        // An abort of `signal` rejects the wait at once, also while the access token waits for its
        // refresh, as `session.fetch` does. The refresh continues for other calls. An aborted
        // signal starts no read, whose rejection no caller would handle.
        const read = async (signal?: AbortSignal) => {
          if (signal?.aborted) throw Signal.aborted(signal)
          if (ended()) throw new Accounts.SignedOutError()
          const accessToken = await Signal.abortable(
            instance.session.accessToken(),
            { signal },
          )
          if (ended()) throw new Accounts.SignedOutError()
          // mppx proves each send of a request anew, such as the paid retry, and a sign-in during
          // the request brings a token of another user, or one that names other APIs. The session can
          // change again once the read selected its token, so the token itself names the resource.
          return Session.same(context.session.get(), session) &&
            Session.tempoId(session) &&
            Api.sameAudience(session.accessToken, { other: accessToken })
            ? accessToken
            : undefined
        }
        // Only a DPoP token takes the `DPoP` scheme and a proof. A Bearer token, such as one that the
        // store saved before the app set its `dpop` key, goes as `Bearer`, as `session.fetch` sends
        // it, since an API refuses a scheme that does not match the token's binding.
        // A refresh without an ID token keeps the earlier one in the session, for a sign-out's
        // hint, so the request sends it only before its expiry, which names no user to an API.
        const idToken = () => {
          const current = context.session.get()
          const value =
            ended() || !Payer.identifies(current, session)
              ? undefined
              : current.idToken
          return value && !Api.expired(value) ? value : undefined
        }
        const from = (accessToken: string, dpop?: Accounts.Config['dpop']) =>
          TempoId.Client.prover({
            accessToken: () => accessToken,
            dpop,
            idToken,
            scope,
          })
        const identity = {
          ...from(''),
          async prove(request, attempt) {
            // An endpoint without mppx's `requiresAuth` takes the credential in `Authorization`,
            // where no access token fits. The credential can pay a transfer that the app already
            // sent, so the request goes out without the identity, in place of a rejection.
            const authorization = request.headers.get('Authorization')
            if (
              authorization &&
              Credential.extractPaymentScheme(authorization) !== null
            )
              return request
            // A local or guest session holds no Tempo ID tokens, so its requests go out without an
            // identity.
            const held = context.session.get()
            if (held && !Session.tempoId(held) && !ended()) return request
            const charged =
              attempt.challenge !== undefined || paid(request) || x402(request)
            const accessToken = await read(request.signal)
              .then((accessToken) => {
                if (accessToken === undefined)
                  throw new Accounts.SignedOutError()
                return accessToken
              })
              .catch((error: unknown) => {
                // A request with a credential, such as the paid retry of a pushed transfer or a
                // session manager's close, still goes out, without the tokens it can no longer
                // read. An aborted request goes out in no case. It rejects with the abort's reason
                // and cancels its body, as `fetch` does, so a streamed body releases its source.
                if (request.signal.aborted) {
                  const reason = Signal.aborted(request.signal)
                  request.body?.cancel(reason).catch(() => {})
                  throw reason
                }
                if (charged) return undefined
                throw error
              })
            if (accessToken === undefined) return request
            // After the token selection, as `session.fetch` records it.
            const requestedAt = Date.now()
            // mppx signs without a nonce. With a nonce, let it attach the ID token but leave
            // the signature to Api.tokenHeaders, so each request signs only once.
            const dpop = Api.bound(accessToken)
              ? instance.config.dpop
              : undefined
            const nonce = dpop
              ? nonces.get(new URL(request.url).origin)
              : undefined
            const result = await from(
              accessToken,
              nonce === undefined ? dpop : undefined,
            ).prove(request, attempt)
            if (nonce !== undefined) {
              const tokenHeaders = await Api.tokenHeaders(instance.config, {
                accessToken,
                method: request.method,
                nonce,
                url: request.url,
              })
              for (const [key, value] of Object.entries(tokenHeaders))
                result.headers.set(key, value)
            }
            requested.set(result, requestedAt)
            // mppx sends no paid request again. The wrapper sends one with a payment credential again
            // only at a `use_dpop_nonce` refusal (RFC 9449 §9). It carries the same credential, which
            // pays once only. Without the resend, a transfer that the app already sent in `push` mode
            // buys nothing. If the session ended since, the caller gets the refusal. An x402 payment
            // goes out once. So does a payment of a JSON-RPC call, which can hold its credential in the
            // body. The wrapper sends none with its credential in a header again either.
            if (copies() && (!charged || paid(request)) && !x402(request))
              resends.set(result, async () => {
                const accessToken = await (charged
                  ? read(request.signal).catch((error: unknown) => {
                      if (request.signal.aborted) throw error
                      return undefined
                    })
                  : read())
                if (accessToken === undefined) return undefined
                return { accessToken, idToken: idToken() }
              })
            return result
          },
          // The endpoint refused a live access token, such as one that expired at the endpoint
          // first. One refresh separates that case from a Tempo ID session that ended elsewhere, as
          // `session.fetch` does. mppx resends an unpaid request once, and never a paid one.
          async retry(response, { request }) {
            // An API that requires a DPoP nonce refuses a proof without its current one, and names
            // it in `DPoP-Nonce` (RFC 9449 §9). That refusal sends the request once more with it.
            const nonce = proves(request.headers)
              ? Api.dpopNonce(response)
              : undefined
            if (nonce !== undefined) {
              nonces.set(new URL(request.url).origin, nonce)
              // The wrapper sent this request again with a nonce already.
              if (nonceResent.has(request)) return undefined
              if (request.signal.aborted) throw Signal.aborted(request.signal)
              // The session of another user or resource answers no refusal of this request.
              return (await resends.get(request)?.()) ? {} : undefined
            }
            // An abort during the read of the response starts no refresh. The hook reads a copy, so
            // it returns no decision, and the caller gets the response and its body, as from fetch.
            const refused = await Signal.abortable(Api.refusesToken(response), {
              signal: request.signal,
            }).catch(() => false)
            if (!refused) return undefined
            // The wrapper sent the request again after a refusal of adopted tokens already.
            if (adoptionResent.has(request)) return undefined
            const sent = request.headers.get('Authorization')?.split(' ')[1]
            const started = context.session.get()
            if (!sent || !started?.refreshToken || ended()) return undefined
            // If another call replaced the refused token already, the resend sends its token. A
            // refused refresh token ends the session, and the call returns the first response.
            // An abort of the request's signal rejects the wait at once, as `session.fetch` does. The
            // refresh continues for other calls.
            // The refresh adopts tokens that another context, such as another process on the store,
            // received after the request read its token, as `session.fetch` does, so it rotates the
            // refresh token no more. The wrapper refreshes once more at a refusal of those tokens.
            if (started.accessToken === sent) {
              const requestedAt = requested.get(request)
              const recovery = await Signal.abortable(
                (requestedAt === undefined
                  ? instance.session
                      .refresh()
                      .then((session) => ({ received: true, session }))
                  : context.session.recover({ refusedToken: sent, requestedAt })
                ).catch(() => undefined),
                { signal: request.signal },
              )
              if (!recovery) return undefined
            }
            // The resend never sends the token of another user or for another resource, which a
            // sign-in since the request brought.
            const latest = await resends
              .get(request)?.()
              .catch(() => undefined)
            if (!latest || latest.accessToken === sent) return undefined
            // An aborted request does not go again.
            if (request.signal.aborted) throw Signal.aborted(request.signal)
            return {}
          },
        } satisfies ReturnType<typeof TempoId.Client.prover>
        // mppx copies each request of a prover with `retry` before it sends it, so it can resend
        // it. A copy of a streamed body holds the whole upload in memory, so a request that cannot
        // go again takes the prover without `retry`.
        const once = { ...identity, retry: undefined }
        if (typeof resend !== 'function') return [resend ? identity : once]
        // mppx selects the provers of a request by their scope as the send starts, and keeps them
        // until the response. So a later answer of `copies` changes no send in progress.
        return [
          {
            ...identity,
            get scope() {
              return copies() ? scope : []
            },
          },
          {
            ...once,
            get scope() {
              return copies() ? [] : scope
            },
          },
        ]
      }

      function payer(
        overrides: mpp.Overrides,
        signing: {
          adopt?: ((session: Session.Any) => void) | undefined
          balance?: boolean | undefined
          check?: (() => void) | undefined
          initial?: Session.Any | undefined
          page?: boolean | undefined
          resend?: boolean | (() => boolean) | undefined
          signal?: AbortSignal | undefined
        } = {},
      ) {
        const settings = {
          autoSwap: overrides.autoSwap ?? options.autoSwap,
          clientId: overrides.clientId ?? options.clientId,
          // An untyped `null` is a malformed `maxAmount`, so only `undefined` falls back.
          maxAmount:
            overrides.maxAmount !== undefined
              ? overrides.maxAmount
              : options.maxAmount,
          maxDeposit: overrides.maxDeposit ?? options.maxDeposit,
          mode: overrides.mode ?? options.mode,
          orderChallenges: overrides.orderChallenges ?? options.orderChallenges,
          payments: registrations.payments,
          resolveAccount: overrides.resolveAccount ?? options.resolveAccount,
        }
        // A named Tempo Account without a session, such as a backend session's, holds no access
        // key, so only the dialog's approval of a subscription pays for it.
        if (!overrides.session && overrides.account) {
          if (typeof document === 'undefined') throw new SubscriptionOnlyError()
          const chainId = instance.config.chainId
          const balance = signing.balance !== false && funds(overrides, chainId)
          return create({
            ...settings,
            account: undefined,
            address: overrides.account,
            chainId,
            classify: retry.classify,
            depositOf: deposits.of,
            fees: [],
            fetch,
            getClient,
            identity: undefined,
            landed: registrations.landed,
            limits: undefined,
            marks: false,
            pay: undefined,
            reverts,
            subscribe: (parameters) => subscribe(parameters, { balance }),
            turn: registrations.turn,
            verify: undefined,
          })
        }

        const current = overrides.session ?? context.session.get()
        if (!current) throw PaymentSession.signedOut(context)
        // A guest session's key pair signs each charge as the root account, with no access key and
        // no identity, since Tempo ID issued it no tokens.
        const guest = overrides.session ? undefined : context.session.get()
        if (guest && Session.guest(guest)) {
          // A sign-out keeps the key pair, so the payer stops once the session ends, holds another
          // account, or starts again, in this tab or another process, as the access key's payer below
          // does.
          const started = ends
          const reads = !DefaultStore.messaged(instance.config.store)
          const ended = () =>
            ends !== started ||
            !Guest.active({ current: context.session.get(), started: guest })
          // A session manager supplies its own check, which lets `close` sign the final voucher of
          // an open channel after the session ends.
          const account = checked(
            Guest.account(instance.config, { session: guest }),
            {
              check:
                signing.check ??
                (() => {
                  if (ended()) throw new Accounts.SignedOutError()
                }),
            },
          )
          return create({
            ...settings,
            account,
            address: account.address,
            chainId: instance.config.chainId,
            classify: retry.classify,
            depositOf: deposits.of,
            fees: [],
            fetch,
            getClient,
            identity: undefined,
            landed: registrations.landed,
            limits: undefined,
            marks: false,
            pay: undefined,
            reverts,
            subscribe: undefined,
            turn: registrations.turn,
            verify: async (options) => {
              if (reads)
                await Signal.abortable(
                  context.session.reload().catch(() => undefined),
                  { signal: options.signal },
                )
              if (ended()) throw new Accounts.SignedOutError()
            },
          })
        }
        // Only a page shows the payment page, and only for the instance's own session.
        const paged =
          signing.page === true &&
          !overrides.session &&
          typeof document !== 'undefined'
        // No access key of the session signs here, and no sign-in adds one, so the payment page
        // pays each charge. The payer holds no access key, so it is the same for each session.
        if (
          paged &&
          Token.ownerSends(current, { chainId: instance.config.chainId })
        ) {
          const chainId = instance.config.chainId
          // The instance's session sends its identity while it holds the same user, as the access
          // key's payer below does.
          const started = ends
          const held = context.session.get()
          const identity =
            held &&
            prover(
              () =>
                ends !== started || !Session.same(context.session.get(), held),
              { resend: signing.resend, session: signing.initial ?? held },
            )
          return create({
            ...settings,
            account: undefined,
            address: undefined,
            chainId,
            classify: retry.classify,
            depositOf: deposits.of,
            fees: [],
            fetch: fetch_identity,
            getClient,
            identity,
            landed: registrations.landed,
            limits: undefined,
            marks: false,
            pay: (transfer) =>
              pay(transfer, { chainId, signal: signing.signal }),
            reverts,
            subscribe: undefined,
            turn: registrations.turn,
            verify: undefined,
          })
        }
        if (!current.accessKey) throw new Accounts.AccessKeyRequiredError()
        // The chain refuses an expired access key, so the payer signs nothing with it. An instance's
        // session whose every access key expired is signed out, since `load` empties it. A live
        // access key on another chain keeps the session, which then needs an access key on this
        // chain, as for `accounts.pay`. A fixed session pays only with its `accessKey`.
        const expired = (session: Session.Any | undefined) =>
          !overrides.session && session && !Session.expired(session)
            ? new Accounts.AccessKeyRequiredError()
            : new Accounts.SignedOutError()
        if (AccessKey.expired(current.accessKey)) throw expired(guest)
        const { clientId, maxAmount, maxDeposit, mode } = settings
        let accessKey = AccessKey.from(current.accessKey)
        // The store read of the access key's registration runs beside the request, and the access
        // key's fill waits for it. A fixed session pays only with its active access key.
        registrations.hydrate(
          overrides.session ? { accessKey: current.accessKey } : current,
        )
        // Another instance on the store, such as another process of a server, signs out without a
        // message to this one, so a charge of the instance's session reads the store before the
        // access key signs. A failed read, such as a store's timeout, keeps the held session, as
        // the core actions' reloads do. A browser's tabs receive each sign-out as a message, whose
        // handler also runs the plugins' hooks, so a tab reads nothing. The instances on a `local`
        // store with `connect`, such as `Store.durableObject`, receive it as a message too.
        const held = overrides.session ? undefined : context.session.get()
        const reads =
          held !== undefined && !DefaultStore.messaged(instance.config.store)
        // Only a single call can change its signer. A manager and an explicit signer stay pinned.
        const selectable = reads && !signing.check && !overrides.signer
        // A sign-out ends the payer for good, so a later sign-in of the same user does not resume
        // its access key for a request that started before the sign-out.
        const started = ends
        // Whether the instance's session ended, or no longer holds this payer's user and Tempo
        // Account, such as after a sign-out or a sign-in of another user, in this tab or in another
        // one. A sign-out does not revoke the access key, so the chain would still accept its
        // signature.
        const ended = () => {
          if (!held) return false
          return (
            ends !== started ||
            !owns(context.session.get(), {
              account: accessKey.account,
              session: held,
            })
          )
        }
        // A fixed session's tokens may belong to another context, so only the instance's session
        // sends its identity, and each request reads its current tokens. They go only with this
        // payer's user: once the session ends or holds another user, the request carries none of
        // that user's tokens beside this payer's payment.
        const initial = signing.initial ?? held
        const identity = initial
          ? prover(ended, { resend: signing.resend, session: initial })
          : undefined
        // The access key can expire, and the session can end, while the request waits for its 402,
        // so the charge checks both again before the access key signs. The payer signs nothing
        // that the chain refuses, and nothing for a session that ended.
        // A store that stalls, such as one that queues commands while it reconnects, answers no
        // read, so an abort of the request's signal rejects the charge during the read.
        const verify = async (options: {
          select?: boolean | undefined
          signal?: AbortSignal | undefined
        }) => {
          // Only the store read and the sign-out check below tell whether the session still holds,
          // so an expired access key throws `Accounts.AccessKeyRequiredError` only after them.
          if (AccessKey.expired(accessKey)) {
            const error = expired(context.session.get())
            if (error instanceof Accounts.SignedOutError) throw error
          }
          if (reads)
            await Signal.abortable(
              context.session.reload().catch(() => undefined),
              { signal: options.signal },
            )
          if (ended()) throw new Accounts.SignedOutError()
          // The access key can also expire while the store read runs, such as a store's timeout.
          if (AccessKey.expired(accessKey)) throw expired(context.session.get())
          const next = context.session.get()
          const previous = accessKey
          if (
            options.select &&
            selectable &&
            held &&
            next?.accessKey &&
            Payer.active(next, held) &&
            !Address.isEqual(
              next.accessKey.keyAuthorization.keyId,
              accessKey.keyAuthorization.keyId,
            )
          ) {
            if (AccessKey.expired(next.accessKey)) throw expired(next)
            accessKey = AccessKey.from(next.accessKey)
            registrations.hydrate(next)
            signing.adopt?.(next)
          }
          // Once the node refused a charge of the access key as revoked, a later challenge that only
          // the access key pays signs nothing and reads no chain. A payment page, a subscription's
          // dialog, or a retry that signs in for a new access key still pays it. The check runs
          // after the store read, so the instance adopts a new access key that another process saved.
          const revocation = revocations.get(revocationName(accessKey))
          if (revocation && !remote && !subscriber) {
            const enabled = overrides.session
              ? false
              : retries(overrides, Number(accessKey.chainId))
            if (enabled === false || enabled.accessKey === false)
              throw new Accounts.AccessKeyRequiredError({
                cause: revocation.error,
              })
          }
          if (previous !== accessKey)
            return {
              fees: FeeAllowance.of(accessKey.keyAuthorization),
              keyed: signingAccount(accessKey),
              limits: accessKey.keyAuthorization.limits,
            }
          return undefined
        }
        // Only a page shows the dialog where the user approves a subscription, and only for the
        // instance's own session. The tab may sign out or switch accounts before the challenge
        // arrives, so the dialog opens only while the session still holds this payer's account.
        // An access key authorizes one chain, so the payer skips a charge offer on any other chain.
        const chainId = Number(accessKey.chainId)
        // Whether a subscription of a balance below its first period shows the deposit page first.
        const balance = signing.balance !== false && funds(overrides, chainId)
        const subscriber =
          held && typeof document !== 'undefined'
            ? (parameters: mpp.Subscription) => {
                if (ended()) throw new Accounts.SignedOutError()
                return subscribe(parameters, { balance })
              }
            : undefined
        // A charge prepares its transaction after `onChallenge`, such as with RPC reads, so the
        // access key can expire, and the session can end, before it signs. A session manager's own
        // check lets `close` sign after the expiry, so only a charge's access key checks both at
        // each signature.
        function signingAccount(accessKey: AccessKey.AccessKey) {
          const tracked = registrations.track(
            AccessKey.toAccount(accessKey, { signer: overrides.signer }),
          )
          return checked(tracked, {
            check:
              signing.check ??
              (() => {
                if (ended()) throw new Accounts.SignedOutError()
                if (AccessKey.expired(accessKey))
                  throw expired(context.session.get())
              }),
          })
        }
        const account = signingAccount(accessKey)
        const { limits } = current.accessKey.keyAuthorization
        const fees = FeeAllowance.of(current.accessKey.keyAuthorization)
        // Only a charge of the instance's session retries a spent limit, so only its refusal reads
        // the access key for the retry.
        const marks = (() => {
          if (!held) return false
          const enabled = retries(overrides, chainId)
          return enabled !== false && enabled.limit !== false
        })()
        // A fixed session's client sends no access token of the instance's session to the relay
        // route, as the viem plugin's client of a fixed session does.
        const getClient_payer =
          overrides.session || signing.signal
            ? (parameters: { chainId?: number | undefined }) =>
                getClient({
                  ...parameters,
                  signal: signing.signal,
                  token: !overrides.session,
                })
            : getClient
        // The payment page pays a charge outside the access key's limits.
        const remote = paged
          ? (transfer: Charge.Transfer) =>
              pay(transfer, { chainId, signal: signing.signal })
          : undefined
        // A payer of an app's own access key is not cached, since the session's access key does not
        // name it. Nor is a payer of a call's own `autoSwap`, `orderChallenges`, or
        // `resolveAccount`, which no name holds, a payer whose access key runs a check, a payer
        // whose registration hold ends at a request's abort, or a payer of an untyped `maxAmount` that
        // is not a string, whose name could match a valid payer's.
        if (
          selectable ||
          overrides.signer ||
          overrides.autoSwap !== undefined ||
          overrides.orderChallenges ||
          overrides.resolveAccount ||
          signing.check ||
          signing.signal ||
          (maxAmount !== undefined && typeof maxAmount !== 'string')
        )
          return recording(
            create({
              ...settings,
              account,
              address: account.address,
              chainId,
              classify: retry.classify,
              depositOf: deposits.of,
              fees,
              fetch: fetch_identity,
              getClient: getClient_payer,
              identity,
              landed: registrations.landed,
              limits,
              marks,
              pay: remote,
              reverts,
              subscribe: subscriber,
              turn: registrations.turn,
              verify,
            }),
            () => accessKey,
          )
        let byAccessKey = payers.get(current.accessKey)
        if (!byAccessKey)
          payers.set(current.accessKey, (byAccessKey = new Map()))
        // JSON keeps an absent setting apart from an empty one, so an empty `maxAmount` still fails.
        // A payer of the instance's session ends with the session, so a later session that holds
        // the same access key takes a new payer.
        const name = JSON.stringify([
          clientId ?? null,
          maxAmount ?? null,
          maxDeposit ?? null,
          mode ?? null,
          reads,
          subscriber !== undefined,
          balance,
          held ? started : null,
          marks,
          paged,
          signing.resend !== false,
          // The identity of a payer sends the tokens of one user and resource.
          scope && initial
            ? [
                Session.subject(initial),
                initial.accessToken && Api.audience(initial.accessToken),
              ]
            : null,
        ])
        const existing = byAccessKey.get(name)
        if (existing) return existing

        const created = recording(
          create({
            ...settings,
            account,
            address: account.address,
            chainId,
            classify: retry.classify,
            depositOf: deposits.of,
            fees,
            fetch: fetch_identity,
            getClient: getClient_payer,
            identity,
            landed: registrations.landed,
            limits,
            marks,
            pay: remote,
            reverts,
            subscribe: subscriber,
            turn: registrations.turn,
            verify,
          }),
          () => accessKey,
        )
        byAccessKey.set(name, created)
        return created
      }

      /** Returns the name of `accessKey` in `revocations`. */
      function revocationName(accessKey: AccessKey.AccessKey) {
        return [
          accessKey.account,
          accessKey.keyAuthorization.keyId,
          Number(accessKey.chainId),
        ]
          .join(':')
          .toLowerCase()
      }

      /**
       * Returns `payer`, which records the node's refusal of a charge of `accessKey` as revoked.
       * Only a refusal that the transport marks counts, so no endpoint's response records one.
       */
      function recording(
        payer: mpp.Payer,
        selected: () => AccessKey.AccessKey,
      ): mpp.Payer {
        const record = (error: unknown): never => {
          if (retry.errorName(error) === 'KeyAlreadyRevoked') {
            const accessKey = selected()
            for (const [name, entry] of revocations)
              if (AccessKey.expired(entry.accessKey)) revocations.delete(name)
            revocations.set(revocationName(accessKey), {
              accessKey,
              error: error as Error,
            })
          }
          throw error
        }
        return {
          ...payer,
          fetch: (input, init) => payer.fetch(input, init).catch(record),
          mcp: (client) => {
            const inner = payer.mcp(client)
            return {
              callTool: (params, resultSchema, options) =>
                inner.callTool(params, resultSchema, options).catch(record),
            }
          },
        }
      }

      /**
       * Loads the instance's stored session. Another instance on the store, such as another process
       * of a server, signs in without a message to this one, so an instance without a session reads
       * the store again before a payment refuses it. The first load reads the store already, so it
       * reads no more. A failed read keeps the session empty. An abort of `signal` ends the wait
       * for the second read. A session that the read adopts runs the sign-in hooks of plugins.
       */
      async function load(options: { signal?: AbortSignal | undefined } = {}) {
        const { signal } = options
        if (signal?.aborted) throw Signal.aborted(signal)
        // Other calls share the first read. An abort ends only this request's wait.
        const empty = await Signal.abortable(PaymentSession.empty(context), {
          signal,
        })
        if (empty || context.session.get()) return
        if (DefaultStore.messaged(instance.config.store)) return
        await Signal.abortable(
          context.session.reload({ hooks: true }).catch(() => undefined),
          { signal: options.signal },
        )
      }

      /** Returns the payer that resolves its access key at each call, as `payer` does. */
      function bind(overrides: mpp.Overrides = {}): mpp.Payer {
        return {
          // A missing session or access key rejects the request, as a failed fetch does. The
          // instance reads its stored session only at `load`, so a payment loads it first, as the
          // core actions do.
          fetch: async (input, request) => {
            // The request sends, and decides whether it can send again, from one read of its
            // `init`, so a getter that answers another body later decides nothing.
            const init = request && Init.membersOf(request)
            // The session at the call, as `session.fetch` captures it, so a sign-in during the load
            // or before a retry adds no token of another user or resource to the request.
            const captured = context.session.renewing() ?? context.session.get()
            if (!overrides.session && !overrides.account)
              await load({ signal: SessionManager.signalOf(input, init) })
            const initial = captured ?? context.session.get()
            // A fixed session signs for a backend, which shows no screen.
            if (overrides.session)
              return payer(overrides, {
                resend: copyable(input, init),
                signal: SessionManager.signalOf(input, init),
              })
                .fetch(input, init)
                .catch((error: unknown) => {
                  throw accessKeyRequired(error)
                })
            // mppx pays each 402 response of one request in turn, so a payment can fail after an
            // earlier one of the same request settled. The request sends again only before its
            // first credential, so no retry pays a settled charge again.
            let sent = false
            const tracked = {
              ...init,
              [credentialCreated]: () => {
                sent = true
              },
            }
            // A subscription reads the balance once for each request, and only for a request that
            // can send again after the deposit page. The read predicts a charge that only the
            // merchant decides, so the request that follows the page reads none, and its
            // subscription opens the dialog, also for a balance that is still too low.
            let balance = resendable(input, init)
            const send = async (adopt?: (session: Session.Any) => void) => {
              try {
                return await payer(overrides, {
                  adopt,
                  balance,
                  initial,
                  page: true,
                  resend: copyable(input, init),
                  signal: SessionManager.signalOf(input, init),
                }).fetch(input, tracked)
              } catch (error) {
                if (shortfall(error)) balance = false
                throw error
              }
            }
            // The retry reads the chain's refusal of the access key, so only a refusal that it
            // leaves becomes the instance's error.
            return retried(send, {
              // A named account holds no access key, so only a deposit resolves its failure.
              kinds: overrides.account
                ? ['balance']
                : ['accessKey', 'balance', 'limit'],
              overrides,
              replayable: () => !sent && resendable(input, init),
              signal: SessionManager.signalOf(input, init),
            }).catch((error: unknown) => {
              throw accessKeyRequired(error)
            })
          },
          // Each call resolves the payer, as `fetch` does, so a call after a load, a renewal, or a
          // sign-out pays with the session that holds then.
          mcp: (client) => ({
            async callTool(params, resultSchema, options) {
              if (!overrides.session && !overrides.account)
                await load({ signal: options?.signal })
              return payer(overrides, { signal: options?.signal })
                .mcp(client)
                .callTool(params, resultSchema, options)
                .catch((error: unknown) => {
                  throw accessKeyRequired(error)
                })
            },
          }),
          session(parameters) {
            if (overrides.session) return expiring({ overrides, parameters })
            if (overrides.account) throw new SubscriptionOnlyError()
            const maxDeposit = overrides.maxDeposit ?? options.maxDeposit
            if (context.session.get())
              return guarded({ maxDeposit, overrides, parameters })
            // The instance reads its stored session only at `load`, such as after a restart, so the
            // manager loads it at its first request, as `fetch` does.
            return SessionManager.deferred(async (waiting) => {
              // A session in memory before the load, such as after a read of the session since the
              // manager's creation, returns without a store read, so the first request reads it.
              const loaded = !context.session.get()
              // The session at the call, as `fetch` captures it, so a sign-in during the load adds no
              // token of another user or resource to the requests of the manager.
              const initial =
                context.session.renewing() ?? context.session.get()
              await load()
              // Only a call that waits on the load skips its store read. After the aborts of all
              // waiting calls, a later request reads the store.
              return guarded({
                initial,
                loaded: loaded && waiting(),
                maxDeposit,
                overrides,
                parameters,
              })
            })
          },
        }
      }

      /**
       * Returns a session manager of a fixed session, which pays nothing once its access key expires,
       * as the fixed session's `fetch` does. Its requests, streams, and top-ups then throw
       * `Accounts.SignedOutError` before any request, and its access key signs nothing. `close`
       * still settles the channel at the amount that the access key signed for, if no request,
       * top-up, or read of a stream of the manager is in progress.
       */
      function expiring(options: {
        overrides: mpp.Overrides
        parameters: Parameters<mpp.Payer['session']>[0]
      }) {
        const { overrides, parameters } = options
        const accessKey = overrides.session?.accessKey
        const check = () => {
          if (accessKey && AccessKey.expired(accessKey))
            throw new Accounts.SignedOutError()
        }
        // The calls of `close` in progress, whose final voucher the access key signs.
        const closing = { count: 0 }
        // The calls of the manager that can sign another credential, as `counted` counts them. mppx
        // signs one also during a `close`, so the check refuses each signature once the access key
        // expires.
        const paying = { count: 0 }
        const manager = counted(
          payer(overrides, {
            check: () => {
              if (closing.count === 0 || paying.count > 0) check()
            },
          }).session(answered(parameters, { paying })),
          { paying },
        )
        // The manager's getters read its own state, so the guard inherits them.
        return Object.create(manager, {
          close: {
            value: async (...args: Parameters<mpp.SessionManager['close']>) => {
              closing.count += 1
              try {
                return await manager.close(...args)
              } finally {
                closing.count -= 1
              }
            },
          },
          fetch: {
            value: async (...args: Parameters<mpp.SessionManager['fetch']>) => {
              check()
              return manager.fetch(...args)
            },
          },
          sse: {
            value: async (...args: Parameters<mpp.SessionManager['sse']>) => {
              check()
              return manager.sse(...args)
            },
          },
          topUp: {
            value: async (...args: Parameters<mpp.SessionManager['topUp']>) => {
              check()
              return manager.topUp(...args)
            },
          },
          ws: {
            value: async (...args: Parameters<mpp.SessionManager['ws']>) => {
              check()
              return manager.ws(...args)
            },
          },
        }) as mpp.SessionManager
      }

      /**
       * Returns a session manager of the instance's session, which pays nothing once the session
       * ends, names another user or Tempo Account, or its access key expires. Its requests, streams,
       * and top-ups throw `Accounts.SignedOutError` before any request. Each one reads the store
       * first outside a browser, so a sign-out of another instance on the store also ends the manager. On a
       * `local` store with `connect`, such as `Store.durableObject`, each sign-out arrives as a message, so
       * it reads nothing. A failed read
       * keeps the instance's session. Its access key also refuses each signature after this
       * instance's sign-out, so a payment that a request started before it, such as a voucher that a
       * stream requests, signs nothing. A new access key of the same user, such as a limit's
       * renewal, keeps the manager paying with its own access key, which the chain still holds.
       * After a sign-in for another resource, a request to an origin of `identity.scope` throws
       * `Accounts.SignedOutError`, and one with a credential goes out without the identity.
       * `close` still settles the channel at the amount that the access key signed for, if no
       * request, top-up, or read of a stream of the manager is in progress.
       */
      function guarded(options: {
        /**
         * The session that the manager started with, whose user and resource its identity names.
         * Defaults to the instance's session.
         */
        initial?: Session.Any | undefined
        /** The caller read the store just before, so the first request reads it no more. */
        loaded?: boolean | undefined
        // The payer's `maxDeposit`, of its overrides or the plugin. Absent without one.
        maxDeposit: string | undefined
        overrides: mpp.Overrides
        parameters: Parameters<mpp.Payer['session']>[0]
      }) {
        const { overrides, parameters } = options
        // Whether the next request skips its store read, since the read before it holds the store's
        // latest copy. Only the first request after the caller's read skips it.
        let fresh = options.loaded === true
        const held = context.session.get()
        const accessKey = held?.accessKey
        // A guest account has no access key limits, so only `maxDeposit` bounds the deposit of its
        // channel.
        const maxDeposit = maxDepositOf(parameters, {
          fallback: options.maxDeposit,
        })
        if (held && Session.guest(held) && maxDeposit === undefined)
          throw new MaxDepositRequiredError()
        // A sign-out ends the manager for good, so a later sign-in of the same user does not resume
        // its access key.
        const started = ends
        const check = () => {
          // A guest session's key pair signs as the root account, with no access key, until the
          // session ends, holds another account, or starts again with the same key pair.
          if (held && Session.guest(held)) {
            if (
              ends !== started ||
              !Guest.active({ current: context.session.get(), started: held })
            )
              throw new Accounts.SignedOutError()
            return
          }
          if (
            !held ||
            !accessKey ||
            ends !== started ||
            AccessKey.expired(accessKey)
          )
            throw new Accounts.SignedOutError()
          // A later session can drop the manager's Tempo Account over several changes, such as a
          // switch that parks it and a sign-in of another one, so each request checks it.
          if (
            !owns(context.session.get(), {
              account: accessKey.account,
              session: held,
            })
          )
            throw new Accounts.SignedOutError()
        }
        // Another instance on the store, such as another process of a server, signs out without a
        // message to this one, so each request reads the store first. A sign-out there empties
        // this instance's session, which ends the manager. A failed read, such as a store's
        // timeout, keeps the instance's session, as the core actions' reloads do. A browser's
        // tabs, and the instances on a `local` store with `connect`, receive each sign-out as a
        // message, whose handler also runs the plugins' hooks, so they read nothing.
        const checkStored = async (signal: AbortSignal | undefined) => {
          // A call that aborts still spends the exemption, so the next call reads the store.
          const exempt = fresh
          fresh = false
          if (signal?.aborted) throw Signal.aborted(signal)
          check()
          if (DefaultStore.messaged(instance.config.store)) return
          if (exempt) return
          await Signal.abortable(
            context.session.reload().catch(() => undefined),
            { signal },
          )
          check()
        }
        // The calls of `close` in progress. Their final voucher signs the amount spent, so the access
        // key signs for them.
        const closing = { count: 0 }
        // The calls of the manager that can sign another credential, as `counted` counts them. mppx
        // signs one also during a `close`, so the check refuses each signature once the session
        // ends.
        const paying = { count: 0 }
        // The requests in progress that go out once, such as one with a streamed body, of which a copy
        // holds the whole upload in memory. mppx sends one request of a manager at a time, so a send
        // during one is its own, or one of a stream or a top-up, whose refusal then goes to the caller.
        const streaming = { count: 0 }
        const sending = async <value>(
          args: Parameters<typeof repeatable>,
          send: () => Promise<value>,
        ) => {
          if (repeatable(...args)) return send()
          streaming.count += 1
          try {
            return await send()
          } finally {
            streaming.count -= 1
          }
        }
        const manager = counted(
          payer(overrides, {
            check: () => {
              if (closing.count === 0 || paying.count > 0) check()
            },
            initial: options.initial,
            resend: () => streaming.count === 0,
          }).session(answered(parameters, { paying })),
          { paying },
        )
        // The manager keeps its access key, so only a deposit resolves a failure of its channel's
        // open or top-up, which the manager signs again at the next call.
        const funded = <value>(
          send: () => Promise<value>,
          request: Pick<
            Parameters<typeof retried>[1],
            'replayable' | 'signal'
          > = {},
        ) =>
          retried(
            async () => {
              await checkStored(request.signal)
              return send()
            },
            {
              ...request,
              accessKey,
              kinds: ['balance'],
              overrides,
            },
          )
        // The manager's getters read its own state, so the guard inherits them.
        return Object.create(manager, {
          close: {
            value: async (...args: Parameters<mpp.SessionManager['close']>) => {
              closing.count += 1
              try {
                return await manager.close(...args)
              } finally {
                closing.count -= 1
              }
            },
          },
          fetch: {
            value: async (...args: Parameters<mpp.SessionManager['fetch']>) => {
              // The resend check and the manager must read the same body, even from a getter.
              if (args[1]) args[1] = Init.membersOf(args[1], { session: true })
              return funded(() => sending(args, () => manager.fetch(...args)), {
                replayable: () => resendable(...args),
                signal: SessionManager.signalOf(...args),
              })
            },
          },
          sse: {
            value: async (...args: Parameters<mpp.SessionManager['sse']>) => {
              // The copy preserves the narrower signal type of the stream options.
              if (args[1])
                args[1] = Init.membersOf(args[1], {
                  session: true,
                }) as (typeof args)[1]
              return funded(() => sending(args, () => manager.sse(...args)), {
                replayable: () => resendable(...args),
                signal: SessionManager.signalOf(...args),
              })
            },
          },
          topUp: {
            value: (...args: Parameters<mpp.SessionManager['topUp']>) => {
              // mppx resolves the channel of a top-up at each call. A request can select another
              // channel while the deposit page shows, and the retry must not top up that one.
              const channelId = manager.channelId
              return funded(async () => {
                if (manager.channelId !== channelId)
                  throw new Error(
                    "Invalid top-up: the session's channel changed while the top-up waited. Call `topUp` again, which tops up the current channel.",
                  )
                return manager.topUp(...args)
              })
            },
          },
          ws: {
            value: (...args: Parameters<mpp.SessionManager['ws']>) =>
              funded(() => manager.ws(...args), {
                signal: args[1]?.signal,
              }),
          },
        }) as mpp.SessionManager
      }

      const current = bind()

      return {
        /** The `fetch` of the payer of the instance's session, as `mpp.Payer` describes it. */
        fetch: current.fetch,
        /**
         * The `session` of the payer of the instance's session. A call returns a payer with
         * overrides. Each payer has two members, `fetch` and `session`, as `mpp.Payer` describes
         * them.
         */
        mpp: Object.assign(bind, { session: current.session }) as mpp.Namespace,
      }
    },
    id: 'mpp',
    setup(value) {
      contexts.set(value.config, value)
    },
  })
}

export declare namespace mpp {
  type Options = Settings & {
    /** Sends each request to an endpoint, and its paid retry. Defaults to the global `fetch`. */
    fetch?: typeof globalThis.fetch | undefined

    /**
     * Sends the session's Tempo ID identity with each request to the origins of `scope`, for an
     * endpoint that verifies it with mppx's Tempo ID extension (`mppx/extensions/identity/tempo`):
     * the access token, with a new proof of the instance's `dpop` key for a DPoP token, and the ID
     * token, which names the user's email address, until it expires. A token refresh may return no
     * ID token, and once the earlier one expires the requests carry none until the next sign-in, so
     * an endpoint that requires the email can refuse a long session. If an endpoint refuses the
     * live access token with `invalid_token`, as `session.fetch` reads it, the tokens refresh once,
     * and an unpaid request goes again with the new access token. As in `session.fetch`, the refresh
     * sends no request if the store holds tokens received after the request, such as from another
     * process on the same store. If the endpoint refuses those tokens too, the tokens refresh once
     * more with a request, and the request goes again. If an endpoint refuses a DPoP
     * proof with `use_dpop_nonce`, the request goes again once with the nonce of its `DPoP-Nonce`
     * header. A paid request then carries the same payment credential, which pays once only, and
     * a new challenge in the answer pays nothing more. An x402 payment, and a payment of an MCP call
     * over HTTP, go out once. Each later DPoP request to the origin signs one proof with the nonce
     * of its last `DPoP-Nonce` header. The requests of a session manager go again as those of
     * `fetch` do, except one with a `Blob`, which goes out once. A request with a streamed body goes
     * out once. A paid request to an endpoint without mppx's `requiresAuth`, which takes the
     * credential in `Authorization`, carries no identity. A payer of a fixed `session` or a named
     * `account` sends none.
     *
     * Each request sends tokens only of the user and the resource that it started with, also in its
     * paid retry, and each request of a session manager those that the manager started with. After a
     * sign-in for another resource, a request with a credential carries no identity, and another one
     * throws `Accounts.SignedOutError`. The next call of `fetch`, or another manager, sends the new
     * tokens. Defaults to no identity.
     *
     * @example
     * ```ts
     * const accounts = Accounts.create({
     *   plugins: [dialog(), mpp({ identity: { scope: ['https://api.example.com'] } })],
     * })
     * ```
     */
    identity?: Identity | undefined
  }

  /** The identity that a payer sends, as {@link Options.identity} describes. */
  type Identity = {
    /**
     * The origins that receive the access token and the ID token, such as
     * `['https://api.example.com']`, or `'*'` for every origin. Each origin receives tokens that
     * act for the user, so name only endpoints that verify Tempo ID. An entry matches by its
     * origin, so `https://API.example.com/` names `https://api.example.com`. `mpp` throws a
     * `TypeError` for an entry with a path, a query, or a fragment.
     */
    scope: readonly string[] | '*'
  }

  /**
   * The settings of the payments, which the plugin's options set for every payer and a call
   * overrides. A call's settings win over the plugin's. The plugin passes `autoSwap` and
   * `orderChallenges` to mppx as they are, and `resolveAccount` without its return value.
   */
  type Settings = {
    /**
     * Whether a charge or a session's deposit first swaps another stablecoin into the challenged
     * currency, on Tempo's exchange, when the account holds too little of it. `{ tokenIn }` names
     * the tokens to swap from, in priority order, and `slippage` the tolerance in percent, 1 by
     * default. With `fallback: false`, the swap uses only `tokenIn`. The access key's limits and
     * scopes must cover the swap's approval and order, or the payment fails. Defaults to `false`.
     */
    autoSwap?: AutoSwap | undefined
    /**
     * The identifier of the app, such as `'mercator.sh'`, whose fingerprint each charge's transfer
     * memo carries, beside the challenge and the endpoint's realm, so that an endpoint attributes
     * the payment to the app. The fingerprint is the first 10 bytes of the identifier's Keccak-256
     * hash. A proof and a session's voucher carry none. Defaults to no fingerprint.
     */
    clientId?: string | undefined
    /**
     * The most that a charge, or a subscription's period, may cost, in the units of its token, such
     * as `'0.1'`, with at most 6 decimals. A larger charge throws `mpp.MaxAmountError` before the
     * access key signs. Before any request, a `maxAmount` that is no decimal amount of 0 or more,
     * such as `''` or `'-1'`, throws `mpp.MaxAmountInvalidError`, and a finer one
     * `mpp.MaxAmountPrecisionError`. Defaults to no maximum, within the access key's token limits.
     */
    maxAmount?: string | undefined
    /**
     * The most that a session's channel holds, in the units of its token, such as `'0.05'`. It
     * caps the deposit that an endpoint suggests and each automatic top-up. A manager's own
     * `topUp(amount)` adds `amount` as given, so the app bounds it. A decimal amount above 0, which
     * a manager of a guest session needs. Defaults to the deposit that the endpoint suggests,
     * within the access key's token limits.
     */
    maxDeposit?: string | undefined
    /**
     * Who broadcasts a charge's transaction: the endpoint (`'pull'`) or the app (`'push'`).
     * Defaults to `'pull'`.
     */
    mode?: 'pull' | 'push' | undefined
    /**
     * Filters and sorts the offers of a 402 response before the access key signs: its charges and,
     * in a browser, for the instance's session or a named `account`, its subscriptions, whose
     * `challenge.intent` is `subscription`. It returns the candidates in preference order, and the
     * payer pays the first. An empty array pays none. A call's override reads the paying account
     * from its own `session`, such as to sort the offers by the account's balances. Defaults to the
     * endpoint's order. If the access key's limits refuse the first charge or session, the default
     * pays the first one that they cover at no higher amount, such as a charge in another stablecoin.
     * Where Tempo ID's payment page pays a charge outside the limits, the endpoint's order stays.
     */
    orderChallenges?: OrderChallenges | undefined
    /**
     * Reads the signing account and the operation of each Tempo charge, proof, and channel before
     * the access key signs. A throw refuses the operation, as {@link ResolveAccount} describes. The
     * payer signs with its own account, whatever the hook returns. Defaults to no hook.
     */
    resolveAccount?: ResolveAccount | undefined
    /**
     * Which failures of a payment show a screen of Tempo ID in a page, then pay again, with no
     * other action from the app: the deposit page in a frame for a balance below the payment, and
     * the embedded sign-in for a new access key for a spent limit or an access key that the chain
     * does not hold. `false` shows none. An object turns on or off the kinds that it names, over
     * the viem plugin's `retry`, and keeps the other kinds. A call's `retry` replaces the plugin's.
     * Defaults to the viem plugin's `retry` of the chain, which defaults to `true`.
     *
     * - A charge of the instance's session retries `accessKey`, `balance`, and `limit`. The whole
     *   request sends again, whose 402 response starts a new payment.
     * - A session manager of the instance's session retries `balance`. The request, stream, or
     *   top-up sends again, which opens or tops up again.
     * - A subscription retries `balance`. The whole request sends again, whose 402 response opens
     *   the dialog.
     *
     * A payer of a fixed `session` never retries. Outside a page, only a charge retries, and only
     * on an instance whose `device` plugin has `onCode`, through a device code, as the viem
     * plugin's `retry` describes. A `Request`
     * whose body the app read cannot send again, so its failure rejects without a screen. Nor can a
     * request whose `init.body` reads once, such as a stream, so the payer pays none.
     *
     * Each kind shows the screen of the viem plugin's `retry`. A payment and a transaction that
     * fail for one reason share one screen. A charge and a session's deposit retry only when the
     * node refused the transaction before it took it, so a retry never pays twice. A request can
     * pay several 402 responses in turn. A charge whose request already sent a credential rejects
     * as it is, since the earlier payment can have settled. Each kind retries once for each call.
     * A session manager keeps its own access key, so it retries only `balance`. A retry of
     * `topUp(amount)` tops up only the channel that the call started with.
     *
     * A merchant charges the first period at the start of a subscription, and refuses a Tempo
     * Account that cannot pay it with a generic error, after the user's approval. So with `balance`
     * on, the payer reads the account's balance of each token of the subscription before the dialog
     * opens. A balance below the period's amount shows the deposit page first, for the missing
     * amount. The request then sends again, and its subscription opens the dialog.
     *
     * The read predicts a charge that only the merchant decides, such as none for a period that is
     * already paid. So the dialog also opens after a deposit page that the user closes, and for a
     * balance that is still too low. The read compares only the period's amount, so it covers no
     * fee that the merchant does not sponsor. A failed read opens the dialog. A request that cannot
     * send again reads no balance.
     *
     * An abort of a request's `signal`, as of the `signal` of `retry`, rejects the payment with the
     * signal's reason. The screen closes once no payment or transaction waits on it, so a screen
     * that another payment shares stays open. A session manager's `fetch`, `sse`, and `ws` take the
     * `signal` of their `init`. An abort also ends the wait for the session manager's store read.
     *
     * A screen stays open while the instance's session can change, such as through a sign-in in
     * another tab. If the session then names another user, or holds no access key of the Tempo
     * Account that the charge started with, the charge rejects with `Accounts.SignedOutError`, and
     * pays nothing.
     */
    retry?: viem.RetryOptions | undefined
  }

  /** The tokens that a payment swaps from, as mppx's `autoSwap` takes them. */
  type AutoSwap = NonNullable<
    NonNullable<Parameters<typeof tempo.charge>[0]>['autoSwap']
  >

  /** A caller of an MCP server's tools, which `Payer.mcp` returns. */
  type Mcp = {
    /**
     * Calls a tool, as the client's `callTool` does, and pays its charge with the access key. The
     * result holds the charge's `receipt`, or `undefined` for a free tool.
     */
    callTool: (
      params: Parameters<Mcp.Client['callTool']>[0],
      resultSchema?: Parameters<Mcp.Client['callTool']>[1],
      options?: Parameters<Mcp.Client['callTool']>[2],
    ) => Promise<McpClient.CallToolResult>
  }

  namespace Mcp {
    /** An MCP SDK client, or any value with its `callTool`. */
    type Client = Parameters<typeof McpClient.wrap>[0]
  }

  /** The order of a 402 response's charge and subscription offers, as mppx's `orderChallenges` takes it. */
  type OrderChallenges = NonNullable<
    Mppx.create.Config<
      readonly [
        readonly ReturnType<typeof tempo.charge>[],
        readonly ReturnType<typeof tempo.subscription>[],
      ]
    >['orderChallenges']
  >

  /**
   * Reads the account and the operation that mppx's Tempo charge and session methods sign, after the
   * payer's checks, such as `maxAmount` and the access key's limits, and before the signature. A
   * throw refuses the operation, except for the machine-token route below. The call that pays then
   * rejects with the hook's error and signs nothing. An abort of the request rejects the call at
   * once, also while the hook runs.
   *
   * mppx's own hook can return another account to sign. The payer ignores the return value, so the
   * access key, or a guest session's root account, signs within the payer's checks. After the hook,
   * the payer reads the session again, and refuses a signature for an expired challenge.
   *
   * The `operation` of each payment:
   *
   * | Payment                    | `operation`                                                     |
   * | -------------------------- | --------------------------------------------------------------- |
   * | A charge of zero, a proof  | `{ kind: 'signPaymentProof' }`                                  |
   * | A charge                   | `{ kind: 'executeCalls', calls }`, without `calls` for `autoSwap` |
   * | A session's channel        | `{ kind: 'authorizePaymentChannel', authority }`                |
   *
   * A channel's `authority` is present only if the payer reuses a channel that the signing account
   * authorizes. If it is absent, mppx can open and fund a new channel.
   *
   * If an endpoint sets `machineTokenEnabled` on a charge, mppx first offers the machine-token route:
   * the MACH approval and the swapper's `swapTo` call. If the hook throws there, mppx pays directly
   * instead. If the route fails, such as for a low MACH balance, mppx reads the hook again for the
   * direct payment.
   *
   * @example
   * ```ts
   * import { Accounts } from 'accounts'
   * import { mpp } from 'accounts/mpp'
   * import { machineTokenDeployments } from 'mppx/tempo'
   *
   * const accounts = Accounts.create({ plugins: [mpp()] })
   * const swap = machineTokenDeployments[4217].swap.toLowerCase()
   *
   * // Pays a charge only through the machine-token route.
   * await accounts
   *   .mpp({
   *     resolveAccount: ({ operation }) => {
   *       if (operation.kind !== 'executeCalls') return
   *       if (operation.calls?.some((call) => call.to.toLowerCase() === swap)) return
   *       throw new Error('The charge offers no MACH payment. Pay without `--mach`.')
   *     },
   *   })
   *   .fetch('https://api.example.com/fortune')
   * ```
   */
  type ResolveAccount = (info: ResolveAccount.Info) => void | Promise<void>

  namespace ResolveAccount {
    /** The account and the operation that the payer signs. */
    type Info = {
      /** The Tempo Account that signs: the access key's account, or a guest session's root account. */
      account: Address.Address
      /** The chain of the operation. */
      chainId: number
      /**
       * What the account signs, as mppx's `ResolveAccountOperation` describes. The hook reads a
       * copy, so a change to it changes nothing that the account signs.
       */
      operation: Operation
      /**
       * The signal of the request that pays, which aborts once the request aborts. Absent for a
       * session's channel, and for a request without a signal.
       */
      signal?: AbortSignal | undefined
    }

    /** What the account signs, as mppx's `ResolveAccountOperation` describes. */
    type Operation = Parameters<
      NonNullable<
        NonNullable<Parameters<typeof tempo.charge>[0]>['resolveAccount']
      >
    >[0]['operation']
  }

  /** The overrides of a payer, for one call. */
  type Overrides = Settings & {
    /**
     * A Tempo Account that pays without a session, such as the account of a backend's session,
     * which the page reads from its backend. The payer holds no access key, so in a page it pays
     * only subscriptions, on the instance's chain, and the user approves each one in Tempo ID's
     * dialog. It loads no session. Its charges and session managers throw
     * `mpp.SubscriptionOnlyError`, and so does `fetch` outside a page. `session` takes precedence.
     * Defaults to the instance's session.
     */
    account?: Address.Address | undefined
    /**
     * A fixed session, such as one that `accounts.backend.get` returns, or an API's connection from
     * `accounts.connections.connect`, whose active access key pays. The payer reads only its registration
     * mark. Defaults to the instance's session, read at each payment.
     */
    session?: Pick<Session.Any, 'accessKey'> | undefined
    /**
     * The account that the app supplied to the sign-in as its access key, which signs for a
     * session's access key without material. Absent, a session's access key without material throws
     * `AccessKey.SignerRequiredError` at each payment.
     */
    signer?: Account.Account | undefined
  }

  /** The payments of one access key. */
  type Payer = {
    /**
     * Sends a request, and pays a 402 charge challenge with the access key, then returns the
     * endpoint's response to the paid retry. An access key authorizes one chain, so the payer skips
     * each charge offer on another chain, and pays the first offer on the access key's chain, in the
     * order of `orderChallenges`. A 402 response without such an offer rejects before the access key
     * signs. Without a fixed `session`, it loads the instance's stored session first, and, outside
     * a browser, reads the store again before the access key signs a charge. If the first load
     * finds no usable session, the payer refuses without another load. Outside a browser, later
     * calls check the store for another process's sign-in. A browser's tabs and instances on a
     * `local` store with `connect`, such as `Store.durableObject`, receive each sign-out and
     * sign-in as a message, and read nothing. If the session ends while the request waits for its
     * 402 challenge, the access key signs nothing, also if this instance signs the same user in
     * again. If another instance signs out and signs the same user in again before this one reads
     * the store, such as at the message of the sign-out, the change counts as a renewal, as for
     * `session`. Without a `signer` override, the first charge uses the replacement access key of
     * the same account and chain. The replacement does not resend the request or the MCP call.
     *
     * In a browser, the `fetch` of the instance's session also pays a 402 subscription challenge. A
     * subscription's credential is the Tempo Account's own signature of the merchant's access key.
     * So the payer opens Tempo ID's dialog, where the user approves the access key once. The access
     * key may send the challenge's amount each period, with `transferWithMemo`, to the challenge's
     * recipient, until the subscription expires. Its key authorization binds the challenge's ID as
     * its witness, as [Witnesses](https://github.com/tempoxyz/id/blob/main/docs/witnesses.md)
     * describes. The merchant holds the access key and charges each period. The instance's session
     * keeps its own access key. A refusal in the dialog rejects once, with the dialog's own error.
     * A payer of a fixed `session`, and any payer outside a browser, pays no subscription. The
     * `fetch` of a named `account` pays only a subscription, in a browser, for that account on the
     * instance's chain.
     *
     * An abort of the request's `signal` rejects the call at once with the signal's reason, also while
     * the node answers no RPC request of the charge. The access key then signs nothing more.
     *
     * @throws {Accounts.SignedOutError} Without a session, or for a session whose every access key
     *   expired, before any request. Before the access key signs a charge, when the access key of a
     *   fixed `session`, or the last access key of the session, expires while the request waits for
     *   its 402 challenge. Before the access key signs a
     *   charge, when the instance, another tab of a browser, or another instance on the store, such
     *   as another process of a server, signed out or signed in another user or Tempo Account.
     *   Before the dialog opens, for a subscription challenge after the tab signed out or switched
     *   accounts.
     * @throws {Accounts.AccessKeyRequiredError} For a session without an access key. For the
     *   instance's session whose access key on the chain expired while another of its access keys
     *   holds, before any request, or before the access key signs a charge if it expires while the
     *   request waits for its 402 challenge. For a proof that the endpoint refuses with status 402,
     *   once a read of the chain finds the access key revoked, without a `cause`.
     *   For a charge that the chain refuses, since it
     *   holds the access key revoked or expired, or does not hold it, with the chain's refusal as
     *   `cause`, after a retry of the `accessKey` kind, if one runs. If no such retry, payment page,
     *   or dialog pays a charge of a revoked access key, a later charge of the same access key throws
     *   it at its challenge, before the access key signs or any read of the chain.
     *   For a charge outside the signed limits, once the read of the chain's limits finds the
     *   access key revoked, without a `cause`. In a browser,
     *   Tempo ID's payment page pays a charge of such an instance's session, if one transfer in
     *   `push` mode pays the charge. The error is then thrown only once a challenge needs an access
     *   key.
     * @throws {AccessKey.SignerRequiredError} For an access key without material, and no `signer`
     *   override.
     * @throws {AccessKey.KeyTypeError} With the `signer` override, for a session whose
     *   authorization is a configurable account's.
     * @throws {LimitError} For a charge in a token that the access key's limits do not name, or
     *   above the whole limit of its token, before the access key signs, once a read of the chain's
     *   limits confirms it. In a browser, Tempo ID's payment page pays such a charge of the
     *   instance's session in place of the error, if one transfer in `push` mode pays the charge. A
     *   charge within the signed limits that the spent limit refuses throws it once the chain
     *   refuses it, after one read of the limit that is left. In both modes, so does a charge whose
     *   transaction reverts since a concurrent charge spent the limit. A charge that can swap from
     *   another token, through `autoSwap` or the endpoint's machine-token route, receives the chain's own
     *   error.
     * @throws {MaxAmountError} For a charge that costs more than `maxAmount`.
     * @throws {MaxAmountInvalidError} For a `maxAmount` that is no decimal amount of 0 or more.
     * @throws {MaxAmountPrecisionError} For a `maxAmount` of more than 6 decimals.
     * @throws {MaxAmountRequiredError} For a charge of a guest session without `maxAmount`.
     * @throws {BalanceError} For a charge whose transaction the node refuses for the balance of its
     *   currency, with the refusal as `cause`, where no deposit page or device code resolves it,
     *   such as on a backend. A refusal that names no amount, such as of the fee token, and a charge
     *   that can swap receive the chain's own error. In `pull` mode, the endpoint's response holds
     *   a refusal of its broadcast. For a subscription whose first period the Tempo Account cannot
     *   pay, when the request cannot send again after the deposit page.
     * @throws {ChainError} For a subscription challenge on another chain than the payer's, before
     *   the dialog opens, and for a 402 response whose every Tempo charge is on another chain than
     *   the payer's, before the access key signs.
     * @throws {ConfigurableAccountError} For a subscription of a configurable Tempo Account, after
     *   the dialog.
     * @throws {SubscriptionOnlyError} For a payer of a named `account` outside a browser, before
     *   any request.
     * @throws {Accounts.RequestError} For a subscription that the user denies in Tempo ID's dialog,
     *   or that Tempo ID refuses. `access_denied` for a charge that the user rejects on the payment
     *   page.
     * @throws {Plugins.viem.RetryAccountError} For a charge whose retry signed in for a new access
     *   key, when the sign-in returned another user or Tempo Account. The instance keeps its
     *   session, and the charge paid nothing. Its `kind` is `accessKey` or `limit`, and its `cause`
     *   is the charge's error.
     * @throws {RetryClosedError} For a payment whose retry the user ended: a close of the deposit
     *   page before a deposit, or a close of the sign-in for a new access key. Its `kind` is
     *   `accessKey`, `balance`, or `limit`, and its `cause` is the payment's error. The payment
     *   paid nothing. A new call of `fetch` retries.
     * @throws {TypeError} For a payment of a request whose `init.body` is a stream or an async
     *   iterator, which reads once, before the access key signs. The paid retry sends the body
     *   again. Pass a string, a `Blob`, or a `Request`, whose stream the payer copies in memory. An
     *   endpoint that asks for no payment receives a stream as `fetch` sends it.
     * @throws {Error} For a payment on a chain that is not a Tempo chain, when the `viem` plugin's
     *   options name no `chain` of that ID.
     */
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    /**
     * Returns a caller of the tools of an MCP server, through `client`, an MCP SDK client. A paid
     * tool answers its call with a charge, as a `-32042` error or a result with the charge in
     * `_meta`. The access key pays the charge, and the caller calls the tool again with the
     * credential in `_meta`. The caller leaves `client` unchanged. Its `callTool` takes the
     * arguments of the client's own `callTool`, and returns its result with the charge's `receipt`.
     *
     * Each call loads and checks the session as `fetch` does, and refuses a charge above
     * `maxAmount` or the access key's limit before the access key signs. A server can charge a call
     * again after its payment, and one call pays at most three charges. The client's transport
     * sends the access token, such as through `accounts.session.fetch`. A refused charge signs in
     * for no new access key, and shows no deposit page, so `retry` does not apply.
     *
     * Another instance on the same `store` can register the access key during a charge, so the chain
     * refuses the charge for good. The caller then checks the session again and sends the failed call
     * once more. A server that runs the tool before the chain includes the charge can run it twice.
     * A call whose `_meta` already holds a credential sends no second time.
     *
     * @throws {Accounts.SignedOutError} As for `fetch`.
     * @throws {Accounts.AccessKeyRequiredError} As for `fetch`.
     * @throws {ChainError} For a tool whose every Tempo charge names another chain, before the access
     *   key signs.
     * @throws {LimitError} As for `fetch`, also for a failed paid call whose charge reverted since a
     *   concurrent charge spent the access key's limit.
     * @throws {MaxAmountError} For a charge that costs more than `maxAmount`.
     * @throws {MaxAmountInvalidError} For a `maxAmount` that is no decimal amount of 0 or more.
     * @throws {MaxAmountPrecisionError} For a `maxAmount` of more than 6 decimals.
     * @throws {MaxAmountRequiredError} For a charge of a guest session without `maxAmount`.
     * @throws {SubscriptionOnlyError} For a payer of a named `account`.
     *
     * @example
     * ```ts
     * import { Client } from '@modelcontextprotocol/sdk/client/index.js'
     * import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
     *
     * const client = new Client({ name: 'agent', version: '1.0.0' })
     * await client.connect(
     *   new StreamableHTTPClientTransport(url, {
     *     fetch: (input, init) => accounts.session.fetch({ init, url: input }),
     *   }),
     * )
     * const { content, receipt } = await accounts
     *   .mpp({ maxAmount: '0.1' })
     *   .mcp(client)
     *   .callTool({ arguments: {}, name: 'fortune' })
     * ```
     */
    mcp: (client: Mcp.Client) => Mcp
    /**
     * Returns a session manager of mppx. Its first request opens a channel on the TIP-1034 channel
     * reserve, each request pays with a voucher of the access key, and `close()` closes the
     * channel. The manager holds the channel in memory, so close it before it is discarded.
     * `parameters` takes the options of mppx's `tempo.session.manager` but the account and the
     * client, such as `maxDeposit`. If the instance holds no session yet, such as after a reload or
     * a restart, the manager loads the stored session at its first request, as `fetch` does.
     *
     * Once the instance's session ends, such as at a sign-out, names another user or Tempo Account,
     * or the manager's access key expires, each request, stream, and top-up of a manager of the
     * instance's session throws `Accounts.SignedOutError` before any request. The manager stays
     * ended after a later sign-in, also of the same user. Outside a browser, each one reads the
     * store first, so a sign-out of another instance on the store, such as another process of a
     * server, also ends the manager. A browser's tabs receive each sign-out as a message. If the
     * other instance signs the same user in again before the next request, the store holds a new
     * access key of the same user, which counts as a renewal. A payment that a request started
     * before then, such as a challenge that arrives later or a voucher that a stream requests,
     * throws `Accounts.SignedOutError` before the access key signs. A new access key of the same
     * user without a sign-out, such as a limit's renewal, keeps the manager paying with its own
     * access key.
     *
     * If the access key of a fixed `session` expires, each request, stream, and top-up of its
     * manager throws `Accounts.SignedOutError` before any request, and the access key signs
     * nothing. `close()` still settles the channel, at the amount that the access key signed for.
     *
     * A manager of a guest session signs with the guest account's key pair, and needs `maxDeposit`,
     * since no access key limits bound its deposit. After a sign-out, its `close()` still signs the
     * final voucher of an open channel.
     *
     * Once the session ends or the access key expires, `close()` signs only while no request,
     * top-up, or read of a stream of the manager is in progress. Otherwise it throws
     * `Accounts.SignedOutError`. An abort of each one before `close()` lets it settle the channel.
     *
     * The manager pays only on the payer's chain. `allowedChainIds` may narrow that policy;
     * it must include the payer's chain. HTTP and SSE select a matching-chain offer. If the access
     * key's limits refuse the first one, they select the first one that the limits cover at no
     * higher amount. A session offer without a chain uses the payer chain. `close()` preserves
     * dependency errors, including a plain `Error` for a replacement challenge on another chain.
     *
     * @throws {Accounts.AccessKeyRequiredError} For a request, stream, or top-up that the chain
     *   refuses, since it holds the access key revoked or expired, or does not hold it, with the
     *   chain's refusal as `cause`, as for `fetch`.
     * @throws {BalanceError} For a request, stream, or top-up whose deposit the node refuses for
     *   the balance, with the refusal as `cause`, as for `fetch`. A stream of `sse` throws it
     *   from its iterator for an automatic top-up. For an automatic top-up of `ws`, mppx closes
     *   the WebSocket instead.
     * @throws {LimitError} For a request, stream, or top-up whose deposit the node refuses for the
     *   access key's limit, with the refusal as `cause`, after a read of the access key and
     *   the limit that is left. A stream of `sse` throws it from its iterator for an automatic top-up. For an automatic top-up
     *   of `ws`, mppx closes the WebSocket instead. A deposit that `autoSwap` swaps into receives the
     *   chain's own error.
     * @throws {ChainError} For a session challenge on another chain than the payer's, except during `close()`.
     * @throws {RangeError} If `allowedChainIds` excludes the payer's chain.
     * @throws {TypeError} If every session offer names a malformed chain ID, or for a request whose
     *   `init.body` reads once, before any payment, as for `fetch`.
     * @throws {MaxDepositInvalidError} For a `maxDeposit` that is no decimal amount above 0, before any request.
     * @throws {MaxDepositRequiredError} For a guest session without `maxDeposit`, before any request.
     * @throws {SubscriptionOnlyError} For a payer of a named `account`, before any request.
     * @throws {Error} For a retry of the manager's `topUp(amount)`, when a request of the manager
     *   selected another channel while the deposit page showed. The manager tops up no channel. A
     *   new call tops up the current channel.
     *
     * @example
     * ```ts
     * import { Accounts } from 'accounts'
     * import { mpp } from 'accounts/mpp'
     * import { dialog } from 'accounts/plugins'
     *
     * const accounts = Accounts.create({ accessKey, plugins: [dialog(), mpp()] })
     *
     * const session = accounts.mpp.session()
     * try {
     *   await session.fetch('https://api.example.com/content')
     * } finally {
     *   await session.close()
     * }
     * ```
     */
    session: (
      parameters?: Omit<
        Parameters<typeof tempo.session.manager>[0],
        'account' | 'client' | 'getClient' | 'resolveAccount'
      > & {
        /**
         * Reads the signing account of each channel, and replaces the payer's
         * {@link Settings.resolveAccount}. The manager ignores its return value.
         */
        resolveAccount?: ResolveAccount | undefined
      },
    ) => SessionManager
  }

  /**
   * A subscription's access key, as mppx requests its signature with `wallet_authorizeAccessKey`,
   * for the Tempo Account that pays.
   */
  type Subscription = {
    /** The Tempo Account that pays. */
    account: Address.Address
    /** The merchant's access key. */
    address: Address.Address
    /** The chain of the challenge. */
    chainId: number
    /** When the subscription ends, in Unix seconds. */
    expiry: number
    /** The signature type of the merchant's access key. */
    keyType: 'p256' | 'secp256k1' | 'webAuthn'
    /** The amount of the token for each period, in base units as hex, and the period in seconds. */
    limits: readonly {
      limit: Hex.Hex
      period: number
      token: Address.Address
    }[]
    /** The `transferWithMemo` call to the merchant's recipient. */
    scopes: KeyAuthorization.KeyAuthorization['scopes']
    /** The challenge's ID, as 32 bytes, which the key authorization binds. */
    witness: Hex.Hex
  }

  namespace Subscription {
    /** The signed key authorization and its Tempo Account, as mppx reads them. */
    type ReturnType = {
      /** The signed key authorization, in the node's RPC format. */
      keyAuthorization: KeyAuthorization.Rpc
      /** The Tempo Account that signed it. */
      rootAddress: Address.Address
    }
  }

  /** A session manager of mppx, as `Payer.session` returns it. */
  type SessionManager = ReturnType<typeof tempo.session.manager>

  /**
   * `accounts.mpp`: the session manager of the instance's session, and a call that returns a payer
   * with overrides, such as another session.
   */
  type Namespace = Pick<Payer, 'session'> & ((overrides?: Overrides) => Payer)
}

/**
 * Returns each entry of `scope` as its serialized origin, such as `https://api.example.com` for
 * `https://API.example.com/`, or `'*'`. mppx compares each entry with the request's origin as a
 * string, so an entry in another form matches no request.
 *
 * @throws {TypeError} For an entry that is no URL, or one with a path, a query, or a fragment, since
 * every path of its origin receives the tokens. The error names at most the origin, since the
 * query or the user information of an entry can hold a secret.
 */
function origins(scope: mpp.Identity['scope']) {
  if (scope === '*') return scope
  return scope.map((entry) => {
    // A malformed entry fails the parse, whose error holds the whole entry as its `input` in
    // Node, so the plugin throws its own error, without that cause.
    const url = (() => {
      try {
        return new URL(entry)
      } catch {
        throw new TypeError(
          'Invalid identity scope: an entry is no URL. Name each origin, such as `https://api.example.com`.',
        )
      }
    })()
    if (url.pathname !== '/' || url.search || url.hash)
      throw new TypeError(
        `Invalid identity scope: an entry of \`${url.origin}\` names a path, a query, or a fragment. Name the origin alone.`,
      )
    return url.origin
  })
}

/**
 * Returns whether `current` is a session of the user of `options.session` that holds an access key,
 * active or parked on another chain, of `options.account`, whose access key thus still pays for it.
 */
function owns(
  current: Session.Any | undefined,
  options: { account: Address.Address; session: Session.Any },
) {
  const { account, session } = options
  if (!current || Session.subject(current) !== Session.subject(session))
    return false
  return [current.accessKey, ...(current.accessKeys ?? [])].some(
    (held) => held && Address.isEqual(held.account, account),
  )
}

/**
 * Returns whether mppx reads the request as an MCP call over HTTP: a JSON-RPC request with an ID in
 * the body, beside an `Mcp-Method` header or an `Accept` header of JSON and an event stream. A
 * challenge can name `Accept` as the header of the credential, which then replaces the one that mppx
 * reads, so the body alone decides. Reads the body of a copy, and only with one of these headers.
 */
async function rpc(request: Request) {
  const accept = request.headers.get('accept')?.toLowerCase() ?? ''
  if (
    !request.headers.has('mcp-method') &&
    !(
      accept.includes('application/json') &&
      accept.includes('text/event-stream')
    ) &&
    Credential.extractPaymentScheme(accept) === null
  )
    return false
  try {
    const message = JSON.parse(await request.clone().text()) as {
      id?: unknown
      jsonrpc?: unknown
      method?: unknown
    } | null
    return (
      message?.jsonrpc === '2.0' &&
      typeof message.method === 'string' &&
      (typeof message.id === 'string' || typeof message.id === 'number')
    )
  } catch {
    return false
  }
}

/** Returns whether `request` carries an x402 payment header, which mppx counts as paid. */
function x402(request: Request) {
  return (
    request.headers.has('payment-signature') || request.headers.has('x-payment')
  )
}

/** Returns whether a header of `request` carries a Payment credential. */
function paid(request: Request) {
  for (const [, value] of request.headers)
    if (Credential.extractPaymentScheme(value) !== null) return true
  return false
}

/**
 * Whether the SDK proved a request with a DPoP access token, and not the app beside a Bearer token,
 * for which the SDK signs no proof that holds a nonce.
 */
function proves(headers: Headers) {
  return (
    headers.has('dpop') && /^dpop\s/i.test(headers.get('Authorization') ?? '')
  )
}

/**
 * Returns the signed transaction of the session credential in `headers`, which opens or tops up a
 * channel. Returns `undefined` for any other credential, and for a malformed one.
 */
function deposited(headers: Headers) {
  for (const [, value] of headers) {
    const serialized = Credential.extractPaymentScheme(value)
    if (serialized === null) continue
    try {
      const { payload } = Credential.deserialize<{
        transaction?: string | undefined
      }>(serialized)
      return payload.transaction
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Returns the fetch that an mppx fetch wrapper wraps, as `Mppx.create` unwraps it. */
function unwrap(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  let current = fetch as typeof fetch & { [wrapper]?: typeof fetch }
  while (current[wrapper]) current = current[wrapper]
  return current
}

/**
 * Returns `parameters` of a session manager whose WebSocket counts in `paying` each voucher
 * request of the endpoint while mppx answers it, so the manager's check reads which signatures
 * answer one. Without a WebSocket implementation, the manager opens no stream, so it returns
 * `parameters` as they are.
 */
function answered(
  parameters: Parameters<mpp.Payer['session']>[0],
  options: { paying: { count: number } },
): Parameters<mpp.Payer['session']>[0] {
  const { paying } = options
  const WebSocket = parameters?.webSocket ?? globalThis.WebSocket
  if (!WebSocket) return parameters
  const requests = (event: Event) => {
    const { data } = event as MessageEvent
    if (typeof data !== 'string') return false
    try {
      return (
        (JSON.parse(data) as { mpp?: unknown } | null)?.mpp ===
        'payment-need-voucher'
      )
    } catch {
      return false
    }
  }
  // A socket identifies each registration of a listener by the listener and its `capture` flag.
  const phase = (options: EventListenerOptions | boolean | undefined) =>
    (typeof options === 'boolean' ? options : options?.capture)
      ? 'capture'
      : 'bubble'
  // mppx's `webSocket` option takes a constructor, which it calls with `new`, so a subclass wraps
  // the listeners of each socket.
  const webSocket = class extends WebSocket {
    // The wrapper of each function listener of `message`, by its phase. A second addition reuses
    // it, so the socket runs the listener once, and a removal removes it.
    readonly #wrappers = {
      bubble: new WeakMap<EventListener, EventListener>(),
      capture: new WeakMap<EventListener, EventListener>(),
    }

    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: AddEventListenerOptions | boolean,
    ) {
      if (type !== 'message' || typeof listener !== 'function')
        return super.addEventListener(type, listener, options)
      const wrappers = this.#wrappers[phase(options)]
      const answer = listener as (this: WebSocket, event: Event) => unknown
      const done = () => {
        paying.count -= 1
      }
      const wrapper =
        wrappers.get(listener) ??
        ((event: Event) => {
          if (!requests(event)) return answer.call(this, event)
          paying.count += 1
          // mppx answers a voucher request in an async listener, which signs before it settles.
          try {
            void Promise.resolve(answer.call(this, event)).then(done, done)
          } catch (error) {
            done()
            throw error
          }
        })
      wrappers.set(listener, wrapper)

      return super.addEventListener(type, wrapper, options)
    }

    override removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: EventListenerOptions | boolean,
    ) {
      const wrapper =
        type === 'message' && typeof listener === 'function'
          ? this.#wrappers[phase(options)].get(listener)
          : undefined
      return super.removeEventListener(type, wrapper ?? listener, options)
    }
  }
  if (!parameters) return { webSocket }
  const source = parameters
  // The payer reads some options by name, also an inherited or non-enumerable one, and spreads the
  // rest into the manager's. So each option but `webSocket` reads from `parameters` itself, with
  // it as the receiver of a getter, and the payer and the manager's guard read the same value. The
  // proxy's own target is empty, so a frozen `parameters` holds no property that it must report.
  const own = (key: PropertyKey) => key === 'webSocket'
  return new Proxy(Object.create(null) as typeof source, {
    get: (_, key) => (own(key) ? webSocket : Reflect.get(source, key, source)),
    getOwnPropertyDescriptor(_, key) {
      if (own(key))
        return {
          configurable: true,
          enumerable: true,
          value: webSocket,
          writable: true,
        }
      const descriptor = Reflect.getOwnPropertyDescriptor(source, key)
      return descriptor && { ...descriptor, configurable: true }
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(source),
    has: (_, key) => own(key) || Reflect.has(source, key),
    ownKeys: () => [...new Set([...Reflect.ownKeys(source), 'webSocket'])],
  })
}

/**
 * Returns `manager`, which counts in `options.paying` each request, stream, top-up, and WebSocket
 * call until it settles, and each read of a stream. mppx signs each credential but the final
 * voucher of `close` within one of them, so the manager's check reads which signatures `close`
 * does not make.
 */
function counted(
  manager: mpp.SessionManager,
  options: { paying: { count: number } },
): mpp.SessionManager {
  const { paying } = options
  const count = async <value>(fn: () => Promise<value>) => {
    paying.count += 1
    try {
      return await fn()
    } finally {
      paying.count -= 1
    }
  }
  // The manager's getters read its own state, so the wrapper inherits them.
  return Object.create(manager, {
    fetch: {
      value: (...args: Parameters<mpp.SessionManager['fetch']>) =>
        count(() => manager.fetch(...args)),
    },
    sse: {
      value: async (...args: Parameters<mpp.SessionManager['sse']>) => {
        const stream = await count(() => manager.sse(...args))
        // mppx answers each voucher request of the stream within the read that receives it.
        return (async function* () {
          const iterator = stream[Symbol.asyncIterator]()
          try {
            while (true) {
              const result = await count(() => iterator.next())
              if (result.done) return
              yield result.value
            }
          } finally {
            await iterator.return?.()
          }
        })()
      },
    },
    topUp: {
      value: (...args: Parameters<mpp.SessionManager['topUp']>) =>
        count(() => manager.topUp(...args)),
    },
    ws: {
      value: (...args: Parameters<mpp.SessionManager['ws']>) =>
        count(() => manager.ws(...args)),
    },
  }) as mpp.SessionManager
}

/**
 * Returns `account`, which runs `options.check` before each signature and after it, so a check that
 * throws keeps the access key, or a guest session's key pair, from signing, and a sign-out during an
 * async signature, such as a guest key pair's read or a WebCrypto signature, releases no signature.
 */
function checked<
  account extends Account.AccessKeyAccount | Account.RootAccount,
>(account: account, options: { check: () => void }): account {
  const { check } = options
  // A root account signs a hash as an access key account does.
  const { sign } = account as Account.AccessKeyAccount
  return {
    ...account,
    // Viem reads `sign` to choose how an account signs a hash, so it stays absent without one.
    ...(sign
      ? {
          async sign(...args: Parameters<typeof sign>) {
            check()
            const signature = await sign(...args)
            check()
            return signature
          },
        }
      : {}),
    async signMessage(
      ...args: Parameters<Account.AccessKeyAccount['signMessage']>
    ) {
      check()
      const signature = await account.signMessage(...args)
      check()
      return signature
    },
    async signTransaction(
      ...args: Parameters<Account.AccessKeyAccount['signTransaction']>
    ) {
      check()
      const signed = await account.signTransaction(...args)
      check()
      return signed
    },
    async signTypedData(
      ...args: Parameters<Account.AccessKeyAccount['signTypedData']>
    ) {
      check()
      const signature = await account.signTypedData(...args)
      check()
      return signature
    },
  } as account
}

/**
 * Throws {@link MaxAmountInvalidError} for a `maxAmount` that is no decimal amount of 0 or more, and
 * {@link MaxAmountPrecisionError} for one with more than a TIP-20 token's 6 decimals.
 */
function assertMaxAmount(maxAmount: string) {
  // An untyped caller, or a parsed config, can pass a number, which has no `split`.
  if (typeof maxAmount !== 'string' || !/^(\d+(\.\d*)?|\.\d+)$/.test(maxAmount))
    throw new MaxAmountInvalidError({ maxAmount })
  // `parseUnits` rounds a finer fraction, which could raise the maximum by a base unit.
  const [, fraction = ''] = maxAmount.split('.')
  // The fraction holds only digits, so a nonzero digit after the sixth decimal is a finer one.
  if (/[1-9]/.test(fraction.slice(6)))
    throw new MaxAmountPrecisionError({ maxAmount })
}

/**
 * Returns the `maxDeposit` of a session manager: the one of `parameters`, else `options.fallback`,
 * the payer's own. Returns `undefined` without either.
 *
 * @throws {MaxDepositInvalidError} For a value that is no decimal amount above 0 with at most 6
 * decimals, such as `''`.
 */
function maxDepositOf(
  parameters: { maxDeposit?: string | undefined } | undefined,
  options: maxDepositOf.Options,
) {
  const value =
    parameters?.maxDeposit !== undefined
      ? parameters.maxDeposit
      : options.fallback
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    !/^(\d+(\.\d*)?|\.\d+)$/.test(value) ||
    /[1-9]/.test(value.split('.')[1]?.slice(6) ?? '') ||
    parseUnits(value, 6) === 0n
  )
    throw new MaxDepositInvalidError({ maxDeposit: value })
  return value
}

declare namespace maxDepositOf {
  type Options = {
    /** The payer's `maxDeposit`, of its overrides or the plugin. */
    fallback: string | undefined
  }
}

/**
 * Throws {@link LimitError} for a charge outside the access key's signed limits, once a read of the
 * chain in one round confirms it. The chain registers an access key that it does not hold yet with
 * the signed limits. For an access key that it holds, its remaining limit decides, since
 * `updateLimit` can raise it. A limit of `options.fee` pays only network fees, so it covers no
 * charge, unless the chain holds more than the signed limit. A failed read throws nothing, so the
 * charge reports the chain's own refusal.
 *
 * @throws {Accounts.AccessKeyRequiredError} For an access key that the chain holds revoked, of which
 *   no limit covers a charge.
 */
async function assertLimit(options: {
  account: Account.AccessKeyAccount
  amount: bigint
  client: Client
  /**
   * The signed limit of the token that pays only network fees, as `FeeAllowance.of` returns it.
   * Absent for a token without one.
   */
  fee: bigint | undefined
  /**
   * The signed limit of the token that the access key sends. Absent for a token that the signed
   * limits do not name, or whose limit pays only fees.
   */
  limit: bigint | undefined
  token: Address.Address
}) {
  const { account, amount, client, fee, limit, token } = options
  const parameters = {
    accessKey: account.accessKeyAddress,
    account: account.address,
  }

  const read = await Promise.all([
    Actions.accessKey.getMetadata(client, parameters),
    Actions.accessKey.getRemainingLimit(client, { ...parameters, token }),
  ]).catch(() => undefined)
  if (!read) return
  const [metadata, { remaining }] = read

  // The chain clears the address of an access key that it holds revoked.
  // The access key signed nothing. A replacement with the same limits cannot pay this charge.
  if (metadata.isRevoked) throw new Accounts.AccessKeyRequiredError()
  const held = Address.isEqual(metadata.address, account.accessKeyAddress)
  // No scope calls the token of a limit that pays only fees, so what is left of the signed limit
  // sends nothing. More than the signed limit is a limit that the chain raised.
  const sends = fee === undefined || remaining > fee
  if (held && sends && amount <= remaining) return
  // The chain holds no limit of a token that the signed limits do not name, unless `updateLimit`
  // raised one. It reads 0 both for no limit and for a raised limit that is spent, so the error
  // names no limit for either. Its message states only that no limit spends the token, which also
  // holds for a limit that pays only fees.
  const named = limit !== undefined || remaining > 0n
  const left = held && sends && named ? remaining : limit
  throw new LimitError({
    amount: formatUnits(amount, 6),
    limit: left === undefined ? undefined : formatUnits(left, 6),
    token,
  })
}

/** A replacement signer and the limits of its own authorization. */
type Replacement = {
  fees: NonNullable<KeyAuthorization.Rpc['limits']>
  keyed: Account.AccessKeyAccount
  limits: KeyAuthorization.Rpc['limits']
}

/** Creates the payer of `account`, or of `address` alone, which pays only subscriptions. */
function create(options: {
  /**
   * The access key that signs each charge and voucher, or a guest session's root account. Absent,
   * the payer pays only subscriptions.
   */
  account: Account.AccessKeyAccount | Account.RootAccount | undefined
  /** The Tempo Account that pays. Absent, the payer pays no subscription. */
  address: Address.Address | undefined
  autoSwap: mpp.AutoSwap | undefined
  chainId: number
  /**
   * Returns the failure of the node's refusal of a send, which the viem plugin's retry marks, or
   * `undefined` for any other error.
   */
  classify: (error: unknown) => Retry.Failure | undefined
  clientId: string | undefined
  /**
   * Returns the deposit of a session's transaction that the node refused with `error`, or
   * `undefined` for any other error.
   */
  depositOf: (error: unknown) => Deposit.Deposit | undefined
  /**
   * The limits of the access key that pay only network fees, as `FeeAllowance.of` returns them. A
   * charge in the token of one needs a limit that the chain raised.
   */
  fees: NonNullable<KeyAuthorization.Rpc['limits']>
  fetch: typeof globalThis.fetch | undefined
  getClient: (parameters: { chainId?: number | undefined }) => Client
  /** Sends the session's Tempo ID identity with each request. Absent, the payer sends none. */
  identity: readonly ReturnType<typeof TempoId.Client.prover>[] | undefined
  /**
   * Records the registration that a signed transaction attached, once the chain confirms it, after
   * the endpoint reports that the transaction landed.
   */
  landed: (
    signed: string,
    confirm: (accessKey: Address.Address) => Promise<boolean>,
  ) => void
  /**
   * The token limits of the access key, in the node's RPC format. Absent, the access key spends any
   * token, and a payer without an access key pays no charge.
   */
  limits: KeyAuthorization.Rpc['limits']
  /**
   * Whether the refusal of a charge for a spent limit reads the access key too, beside its limit,
   * for a retry of `limit` that then reads the chain no more. An MCP caller never reads it.
   */
  marks: boolean
  maxAmount: string | undefined
  maxDeposit: string | undefined
  mode: 'pull' | 'push' | undefined
  orderChallenges: mpp.OrderChallenges | undefined
  /**
   * Sends a charge's transfer through Tempo ID's payment page, and returns the Tempo Account that
   * paid and the hash of its transaction. Absent, the payer shows no payment page.
   */
  pay:
    | ((
        transfer: Charge.Transfer,
      ) => Promise<{ account: Address.Address; hash: Hex.Hex }>)
    | undefined
  /** The HTTP request of each charge's signer and fill. */
  payments: viem.Registrations['payments']
  resolveAccount: mpp.ResolveAccount | undefined
  /** The reverted receipts of the transactions that the payer sent itself. */
  reverts: Reverts
  /** Signs a subscription's access key for the Tempo Account. Absent, the payer pays no subscription. */
  subscribe:
    | ((parameters: mpp.Subscription) => Promise<mpp.Subscription.ReturnType>)
    | undefined
  /**
   * Waits until no other charge carries the key authorization of the access key, and returns the
   * end of the charge's turn, as `viem.Registrations['turn']` describes.
   */
  turn: viem.Registrations['turn']
  /**
   * Rejects a charge before the access key signs, such as once the session ended. An abort of
   * `options.signal`, the request's signal, rejects it with the signal's reason.
   */
  verify:
    | ((options: {
        select?: boolean | undefined
        signal?: AbortSignal | undefined
      }) => Promise<Replacement | void>)
    | undefined
}): mpp.Payer {
  const {
    account,
    address,
    autoSwap,
    chainId,
    classify,
    clientId,
    depositOf,
    fetch,
    getClient,
    identity,
    landed,
    marks,
    maxAmount,
    maxDeposit,
    mode,
    orderChallenges,
    pay,
    payments,
    resolveAccount,
    reverts,
    subscribe,
    turn,
    verify,
  } = options
  // The access key of `account`, whose registration and limits the chain holds. A guest session's
  // root account holds none.
  // Only an uncached payer can replace its signer, and only before its first credential.
  let keyed = account?.source === 'accessKey' ? account : undefined
  let { fees, limits } = options
  // The offers outside the signed limits that the chain's limits cover, as `payable` read them.
  const confirmed = new WeakSet<Challenge.Challenge>()
  // Whether the chain's limits cover the currency of each first offer that a session manager read. Its
  // access key never changes, so it reads the chain once, and keeps the currency of its channel, also
  // once the channel's deposit spends the limit.
  const decided = new Map<string, boolean>()
  // Whether the payer sent a credential, after which no replacement access key signs.
  let credited = false
  // The request's signal of each account that `signer` returns, which mppx passes to
  // `resolveAccount` as its `account`.
  const signals = new WeakMap<object, AbortSignal>()
  // A payer of the payment page alone holds no access key. `check` pays each of its charges or
  // refuses it, so the method signs nothing.
  const charge =
    account || pay
      ? ([
          tempo.charge({
            ...(account ? { account } : {}),
            expectedChainId: chainId,
            getClient,
            ...(autoSwap !== undefined ? { autoSwap } : {}),
            ...(clientId !== undefined ? { clientId } : {}),
            ...(mode ? { mode } : {}),
            ...(resolveAccount
              ? { resolveAccount: resolved(resolveAccount) }
              : {}),
          }),
        ] as const)
      : ([] as readonly ReturnType<typeof tempo.charge>[])

  /**
   * Returns whether the access key's signed limits cover the amount of an offer. Returns `undefined`
   * where they decide nothing: without signed limits, for no amount above 0, and for a malformed offer.
   */
  function covers(challenge: Challenge.Challenge) {
    if (!keyed || !limits) return undefined
    try {
      const amount = BigInt(String(challenge.request.amount ?? 0))
      const token = TempoAddress.resolve(
        String(challenge.request.currency) as TempoAddress.Address,
      )
      if (amount <= 0n) return undefined
      // A limit that pays only network fees sends nothing.
      if (fees.some((entry) => Address.isEqual(entry.token, token)))
        return false
      const entry = limits.find((entry) => Address.isEqual(entry.token, token))
      return entry !== undefined && amount <= BigInt(entry.limit)
    } catch {
      return undefined
    }
  }

  /**
   * Returns the first offer of `candidates` that the access key's signed limits cover, once they refuse
   * the first one: a live offer of the same intent, at no higher amount. Returns `undefined` without one.
   * A swap spends a token that the payer does not know, so the limits decide no offer that can swap. The
   * Tempo Account signs a subscription, so they decide none either.
   */
  function alternative<
    const candidate extends { challenge: Challenge.Challenge },
  >(candidates: readonly candidate[], options: payable.Options = {}) {
    const first = candidates[0]?.challenge
    if (!first || first.intent === 'subscription') return undefined
    if (swaps(first, options) || covers(first) !== false) return undefined
    return candidates.find(
      ({ challenge }) =>
        challenge.intent === first.intent &&
        !swaps(challenge, options) &&
        !(challenge.expires && Date.parse(challenge.expires) <= Date.now()) &&
        covers(challenge) === true &&
        BigInt(String(challenge.request.amount)) <=
          BigInt(String(first.request.amount)),
    )
  }

  /**
   * Returns `candidates` in the endpoint's order, with the offer of {@link alternative} in front once the
   * chain's limits refuse the first one too. So an access key with a limit of one stablecoin pays an
   * endpoint that lists another one first. Only such a response reads the chain. Where Tempo ID's
   * payment page pays what the access key cannot, the order stays.
   */
  async function payable<
    const candidate extends { challenge: Challenge.Challenge },
  >(
    candidates: readonly candidate[],
    options: payable.Options = {},
  ): Promise<readonly candidate[]> {
    if (pay || !alternative(candidates, options)) return candidates
    // Another instance on the store can have replaced the access key since the request started, and the
    // replacement can cover the first offer. A session manager keeps its own access key.
    const replacement = options.pinned
      ? undefined
      : await verify?.({ select: !credited })
    if (replacement) ({ fees, keyed, limits } = replacement)
    const next = alternative(candidates, options)
    const first = candidates[0]?.challenge
    if (!next || !first) return candidates

    const currency = String(first.request.currency).toLowerCase()
    const covered =
      (options.pinned ? decided.get(currency) : undefined) ??
      (await confirm(first).then(
        () => true,
        (error: unknown) => {
          if (!(error instanceof LimitError)) throw error
          return false
        },
      ))
    decided.set(currency, covered)
    if (covered) {
      confirmed.add(first)
      return candidates
    }
    return [next, ...candidates.filter((candidate) => candidate !== next)]
  }

  /**
   * Throws {@link LimitError} for an offer outside the access key's signed limits, once a read of the
   * chain confirms it, as `assertLimit` describes.
   */
  async function confirm(challenge: Challenge.Challenge) {
    if (!keyed) return
    const token = TempoAddress.resolve(
      String(challenge.request.currency) as TempoAddress.Address,
    )
    const fee = fees.find((entry) => Address.isEqual(entry.token, token))
    const entry = fee
      ? undefined
      : limits?.find((entry) => Address.isEqual(entry.token, token))
    await assertLimit({
      account: keyed,
      amount: BigInt(String(challenge.request.amount ?? 0)),
      client: getClient({ chainId }),
      fee: fee ? BigInt(fee.limit) : undefined,
      limit: entry ? BigInt(entry.limit) : undefined,
      token,
    })
  }

  /**
   * Returns whether an offer can spend another token than its currency, such as through `autoSwap` or
   * the endpoint's machine-token route.
   */
  function swaps(
    challenge: Challenge.Challenge,
    options: payable.Options = {},
  ) {
    const details = challenge.request.methodDetails as
      | { machineTokenEnabled?: boolean | undefined }
      | undefined
    return (
      !!(options.autoSwap ?? autoSwap) || details?.machineTokenEnabled === true
    )
  }

  /**
   * Reads each charge's amount and limit before the access key signs, for `fetch` and `mcp`. A
   * TIP-20 token has 6 decimals. Returns the credential of a charge that the payment page paid, or
   * `undefined` for a charge that the access key pays.
   */
  async function check(
    challenge: Challenge.Challenge,
    options: {
      call?: Turn | undefined
      select: boolean
      signal?: AbortSignal | undefined
    },
  ): Promise<string | undefined> {
    // Only a guest session's account signs as the root account, with no limits but `maxAmount`.
    if (
      maxAmount === undefined &&
      account?.source === 'root' &&
      BigInt(String(challenge.request.amount ?? 0)) > 0n
    )
      throw new MaxAmountRequiredError()
    if (maxAmount !== undefined) {
      const amount = BigInt(String(challenge.request.amount ?? 0))
      if (amount > parseUnits(maxAmount, 6))
        throw new MaxAmountError({
          amount: formatUnits(amount, 6),
          maxAmount,
        })
    }
    // The store read of `verify` runs first, so another instance's sign-out refuses the charge with
    // `Accounts.SignedOutError`, and the instance adopts the stored session.
    const replacement = await verify?.({
      select: options.select,
      signal: options.signal,
    })
    if (replacement) {
      ;({ fees, keyed, limits } = replacement)
      // Release the old turn before waiting for the new one. The wait can outlast a sign-out.
      if (options.call && BigInt(String(challenge.request.amount ?? 0)) > 0n) {
        options.call.end?.()
        options.call.end = await acquire(replacement.keyed, {
          signal: options.signal,
        })
        await verify?.({ signal: options.signal })
      }
    }
    // A charge in a token that the signed limits do not name, or above a whole limit, needs a
    // limit that the chain raised since the sign-in, such as through `updateLimit`. So does a
    // charge in a token whose limit pays only network fees, which no scope sends. A proof spends
    // nothing, so any token's proof passes, and a charge within the signed limits reads nothing.
    // A swap, such as through `autoSwap` or the endpoint's machine-token route, spends another
    // token than the currency, whose limit the payer does not know, so the chain decides.
    // The payment page sends one transfer, which pays a charge in `push` mode.
    const transfer = pay
      ? Charge.transfer(challenge, {
          chainId,
          ...(clientId !== undefined ? { clientId } : {}),
          ...(mode ? { mode } : {}),
        })
      : undefined
    const remote =
      pay && transfer
        ? async () =>
            Charge.credential(challenge, {
              chainId,
              ...(await pay(transfer)),
            })
        : undefined
    // A payer without an access key signs nothing, so it pays only a charge that the payment page
    // pays. Any other charge, such as a proof, needs an access key.
    if (!account && challenge.intent === 'charge') {
      if (!remote) throw new Accounts.AccessKeyRequiredError()
      return await remote()
    }
    // The method's schema accepts any currency string, in either address format. `covers` leaves a
    // currency that is no address to mppx, which refuses it.
    if (
      challenge.intent === 'charge' &&
      !swaps(challenge) &&
      covers(challenge) === false &&
      !confirmed.has(challenge)
    )
      try {
        await confirm(challenge)
      } catch (error) {
        // The access key cannot pay the charge, so the payment page pays it from the account.
        const uncovered =
          error instanceof LimitError ||
          error instanceof Accounts.AccessKeyRequiredError
        if (!uncovered || !remote) throw error
        return await remote()
      }
    // mppx checks the expiry only before `challenge.received`, and the turn of an earlier charge
    // can outlast the challenge, so the access key signs no charge of an expired challenge.
    if (challenge.expires) Expires.assert(challenge.expires, challenge.id)
    return undefined
  }

  /**
   * Returns `account` for the credential of `options.challenge`, which reads `options.signal` and
   * the challenge's expiry before each signature and after it. mppx awaits `resolveAccount` and
   * prepares a charge's transaction, such as with RPC reads, before the signature, so an abort or
   * the expiry during either signs nothing. The account is the request's own, so another request's
   * abort refuses no signature.
   */
  function signer(
    account: Account.AccessKeyAccount | Account.RootAccount,
    options: {
      challenge: Challenge.Challenge
      payment?: object | undefined
      signal?: AbortSignal | undefined
    },
  ) {
    const { challenge, signal } = options
    const signing = checked(account, {
      check: () => {
        if (signal?.aborted) throw Signal.aborted(signal)
        if (challenge.expires) Expires.assert(challenge.expires, challenge.id)
      },
    })
    if (options.payment) payments.set(signing, options.payment)
    if (signal) signals.set(signing, signal)
    return signing
  }

  /**
   * Returns mppx's `resolveAccount` for the payer's hook. mppx's own hook can return another
   * account, which would sign outside the access key's checks, so the returned hook returns
   * `undefined`, and mppx signs with the payer's account. The hook reads a copy of the operation,
   * so it changes no call that the account signs.
   */
  function resolved(
    hook: mpp.ResolveAccount,
  ): NonNullable<
    NonNullable<Parameters<typeof tempo.charge>[0]>['resolveAccount']
  > {
    return async (info) => {
      const signal = signals.get(info.account)
      const operation = ((): mpp.ResolveAccount.Operation => {
        const { operation } = info
        if (operation.kind === 'executeCalls')
          return {
            ...operation,
            ...(operation.calls
              ? { calls: operation.calls.map((call) => ({ ...call })) }
              : {}),
          }
        // mppx reuses a channel only if the account can sign its vouchers, else it opens a new one,
        // so the hook reads the authority of a channel that the account reuses only.
        const authority =
          (info.account as { accessKeyAddress?: Address.Address })
            .accessKeyAddress ?? info.account.address
        if (
          operation.kind === 'authorizePaymentChannel' &&
          operation.authority &&
          !Address.isEqual(operation.authority, authority)
        )
          return { kind: operation.kind }
        return { ...operation }
      })()
      // A hook can wait on the user, such as for a confirmation, so an abort rejects at once.
      await Signal.abortable(
        (async () =>
          hook({
            account: info.account.address,
            chainId: info.chainId,
            operation,
            ...(signal ? { signal } : {}),
          }))(),
        { signal },
      )
      // Another instance can sign out while the hook runs, so the store read runs again.
      await verify?.({ signal })
      return undefined
    }
  }

  // The request of each challenge in progress, which `onChallenge` reads, by the challenge's
  // `createCredential`, which mppx creates for each challenge of each request and passes to both
  // `onChallengeReceived` and `onChallenge`. The endpoint names the challenge's ID, so
  // concurrent requests can receive challenges of the same ID, and each reads only its own.
  // The challenge's entry is removed with `createCredential` once the request settles.
  const requests = new WeakMap<object, Challenged>()
  const http = MppxTransport.http()
  /**
   * Returns a fetch that sends each request through `source`. It records the registration that the
   * transaction of the request's session credential attached, once the endpoint accepts it and the
   * chain confirms it. So the next transaction waits for one read, not for the turn of a transaction
   * that nothing else reports. A WebSocket sends its transaction in a frame, so `ws` records nothing.
   */
  function observe(source: typeof globalThis.fetch): typeof globalThis.fetch {
    const observed: typeof globalThis.fetch = async (input, init) => {
      const response = await unwrap(source)(input, init)
      if (!response.ok || !keyed) return response
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      )
      const signed = deposited(headers)
      if (signed) landed(signed, confirmation(keyed))
      return response
    }
    // A session manager inherits the identity provers of an mppx `fetch` of the app.
    if (provers in source)
      Object.assign(observed, { [provers]: source[provers] })
    return observed
  }
  const fetch_observed = observe(
    fetch ?? ((input, init) => unwrap(globalThis.fetch)(input, init)),
  )
  const mppx = Mppx.create({
    // Only a session manager with the identity sends its credentials through this fetch.
    ...(identity ? { fetch: fetch_observed } : fetch ? { fetch } : {}),
    ...(identity ? { identity } : {}),
    // mppx flattens the nested arrays. Each type holds its method without the method too, so the
    // type of `orderChallenges` admits both offers.
    methods: [
      charge,
      // A subscription's credential is the Tempo Account's own signature of the merchant's access
      // key. The account names no signer, so mppx requests it with `wallet_authorizeAccessKey`,
      // which the client's transport answers with Tempo ID's dialog.
      subscribe && address
        ? ([
            tempo.subscription({
              account: address,
              getClient: (parameters) => {
                const client = getClient(parameters)
                return createClient({
                  chain: client.chain,
                  // A refusal in the dialog, such as a denial, is final, so Viem retries nothing.
                  transport: custom(
                    {
                      async request(request) {
                        if (request.method !== 'wallet_authorizeAccessKey')
                          return client.request(request as never)
                        const [parameters_] = request.params as [
                          Omit<mpp.Subscription, 'account' | 'chainId'>,
                        ]
                        return subscribe({
                          ...parameters_,
                          account: address,
                          chainId: client.chain?.id ?? chainId,
                        })
                      },
                    },
                    { retryCount: 0 },
                  ),
                })
              },
              // A subscription acts on the session's chain only, as a charge does, so a challenge
              // on another chain opens no dialog. mppx reads an absent chain as Tempo testnet.
              validateRequest: (request) => {
                const requested =
                  request.methodDetails?.chainId ?? tempoModerato.id
                if (requested !== chainId)
                  throw new ChainError({ chainId, requested })
              },
            }),
          ] as const)
        : ([] as readonly ReturnType<typeof tempo.subscription>[]),
    ],
    // mppx passes no signal to `onChallenge`, so each request's signal comes from its event.
    onChallenge: async (challenge, { createCredential }) => {
      const request = requests.get(createCredential)
      assertRepeatable(request?.call.body)
      const paid = await check(challenge, {
        call: request?.call,
        select:
          !!request && !request.call.sent && challenge.intent === 'charge',
        signal: request?.signal,
      })
      if (request) request.keyed = paid === undefined
      // A subscription's credential is the Tempo Account's own signature, which no access key signs.
      if (
        paid !== undefined ||
        !request ||
        !account ||
        challenge.intent !== 'charge'
      )
        return paid
      // mppx creates a charge's credential without the request's signal, and in `push` mode sends
      // its transaction, so the request's own account reads the signal and the expiry, as `signer`
      // describes. A retry of the same challenge reuses its credential, as mppx's own credential
      // does, and an abort refuses the reuse too.
      if (request.signal?.aborted) throw Signal.aborted(request.signal)
      request.credential ??= createCredential({
        account: signer(keyed ?? account, {
          challenge,
          payment: request.call,
          signal: request.signal,
        }),
      })
      return request.credential
    },
    orderChallenges: orderChallenges ?? ((candidates) => payable(candidates)),
    // The payer pays only through its own `fetch`, so the app's other requests stay unchanged.
    polyfill: false,
    // The turn of each request keeps the offers of its 402 response, so a request whose every
    // charge is on another chain fails with `ChainError`. The transport receives the request's own
    // `init`, also through an identity or a wrapped fetch.
    transport: MppxTransport.from({
      ...http,
      async getChallenges(response, request) {
        const offers = await http.getChallenges(response, request)
        const call = (request as { [turnOf]?: Turn | undefined } | undefined)?.[
          turnOf
        ]
        if (call) call.offers = offers
        return offers
      },
    }),
  })
  // Each concurrent charge of an access key that the chain does not hold would attach its key
  // authorization, and the chain registers it only once, so the node keeps the other transactions.
  // So a charge waits for the turn of its access key before `onChallenge` and the signature, and
  // the request ends the turn once it settles. A proof sends no transaction. An abort of the request
  // ends its wait.
  mppx.onChallengeReceived(async (payload) => {
    const call = (
      payload.init as { [turnOf]?: Turn | undefined } | undefined
    )?.[turnOf]
    const signal = SessionManager.signalOf(payload.input, payload.init)
    // A selected offer's failure keeps its own error, so the request reads no other chain.
    if (call) call.offers = undefined
    if (call) {
      // The endpoint chooses the challenge's ID, so only an identical challenge reuses an entry.
      const key = Challenge.serialize(payload.challenge)
      const challenges = (call.challenges ??= new Map())
      const request = challenges.get(key) ?? { call, signal }
      challenges.set(key, request)
      requests.set(payload.createCredential, request)
    }
    if (!call) return undefined
    const { intent, request } = payload.challenge
    if (intent !== 'charge' || BigInt(String(request.amount ?? 0)) === 0n)
      return undefined
    // A guest session's root account reads the charge too, for a refusal of its balance.
    call.charge = charged(payload.challenge)
    if (!keyed || call.end) return undefined
    call.end = await acquire(keyed, { signal })
    return undefined
  })

  function acquire(
    keyed: Account.AccessKeyAccount,
    options: { signal: AbortSignal | undefined },
  ) {
    return turn(
      {
        accessKey: keyed.accessKeyAddress,
        address: keyed.address,
        chainId,
      },
      {
        keyAuthorizationManager: keyed.keyAuthorizationManager,
        signal: options.signal,
      },
    )
  }
  // In `pull` mode, the endpoint broadcasts the charge's transaction, and returns a paid response only
  // once it landed. The endpoint's receipt is unverified, so the chain's keychain confirms the access
  // key before it counts as registered.
  // mppx passes a copy of the request's `init` to its events, with the callback of the payer's retry.
  mppx.onCredentialCreated((payload) => {
    const init = payload.init as
      | {
          [credentialCreated]?: (() => void) | undefined
          [turnOf]?: Turn | undefined
        }
      | undefined
    init?.[credentialCreated]?.()
    const call = init?.[turnOf]
    if (!call) return
    credited = true
    call.credential = payload.credential
    call.credentials = (call.credentials ?? 0) + 1
    call.sent = true
    call.signed = call.challenges?.get(
      Challenge.serialize(payload.challenge),
    )?.keyed
  })
  mppx.onPaymentResponse((payload) => {
    // mppx passes a clone of an instance of the global Response, which tees its body. The observer
    // reads only headers, so it cancels its branch, which then buffers none of the body, and a
    // cancellation of the app's branch reaches the endpoint. The cancellation settles only once the
    // app's branch ends, so nothing awaits it. mppx passes any other response itself, whose body is
    // the app's, so it stays open.
    if (typeof Response !== 'undefined' && payload.response instanceof Response)
      void payload.response.body?.cancel().catch(() => undefined)
    // Only a receipt of a successful payment shows that the transaction landed. A missing or invalid
    // receipt records nothing.
    const receipt = (() => {
      try {
        return Receipt.fromResponse(payload.response)
      } catch {
        return undefined
      }
    })()
    if (receipt?.status !== 'success') return
    record(payload.credential)
  })

  /**
   * Records the registration that the transaction of a paid credential attached, once the chain
   * confirms it. A subscription's credential is a key authorization, which no access key of the
   * payer signs, so it records nothing.
   */
  function record(serialized: string) {
    const payload = (() => {
      try {
        return Credential.deserialize<{
          signature?: string | undefined
          type: string
        }>(serialized).payload
      } catch {
        // A challenge can make the credential larger than the decoder accepts. The payment keeps its
        // own outcome.
        return undefined
      }
    })()
    if (!keyed || payload?.type !== 'transaction' || !payload.signature) return
    landed(payload.signature, confirmation(keyed))
  }

  /**
   * Returns the check of the access key that a transaction of the account of `keyed` registered,
   * which reads the chain.
   */
  function confirmation(keyed: Account.AccessKeyAccount) {
    return async (accessKey: Address.Address) => {
      const metadata = await Actions.accessKey.getMetadata(
        getClient({ chainId }),
        { accessKey, account: keyed.address },
      )
      return !metadata.isRevoked && Address.isEqual(metadata.address, accessKey)
    }
  }

  /**
   * Returns the receipt read of the transaction of a charge's credential, which reads the chain at
   * most once. A receipt records the registration that the transaction attached, since the chain
   * applies the key authorization of each transaction that it includes, also of one that reverts.
   * So the next charge attaches no key authorization, which the node refuses. With
   * `options.pushed`, it also reads the receipt of a transaction that the payer sent itself in
   * `push` mode, from the answer of the send if that reverted. Returns `undefined` for a credential that names no transaction.
   */
  function receiptOf(
    serialized: string,
    options: {
      /** Whether the access key signed each transaction that a credential names by its hash. */
      pushed?: boolean | undefined
    } = {},
  ): Inclusion | undefined {
    const signed = transaction(serialized)
    const hash =
      signed?.hash ?? (options.pushed ? pushedHash(serialized) : undefined)
    if (!hash) return undefined
    const client = getClient({ chainId })
    let pending: Promise<Inclusion.Settled> | undefined
    const receipt: Inclusion = {
      read() {
        const sent = reverts.get(hash)
        reverts.delete(hash)
        if (sent) pending ??= Promise.resolve({ receipt: sent })
        pending ??= getTransactionReceipt(client, { hash }).then(
          (value) => {
            // The receipt is the chain's own, so the registration needs no read to confirm it.
            if (signed?.keyAuthorization)
              landed(signed.serialized, () => Promise.resolve(true))
            return { receipt: value }
          },
          (error: unknown) => ({ error }),
        )
        return pending
      },
    }
    return receipt
  }

  /**
   * Returns whether the chain refuses the signed transaction of `serialized` for good, since it
   * attaches the key authorization of an access key that another sender registered, such as a
   * charge of another instance on the same `store`. Only a `KeyAuthorized` log of another
   * transaction in the last {@link registrationBlocks} blocks proves it. Records the registration
   * then, so the next charge attaches no key authorization. Returns `false` after a failed read.
   */
  async function superseded(serialized: string) {
    if (!keyed) return false
    const signed = transaction(serialized)
    if (!signed?.keyAuthorization) return false

    const client = getClient({ chainId })
    const { accessKeyAddress } = keyed
    // The height starts the log read only, so it runs beside the registration read. Viem's cached
    // height can be below the registration's block, so the read skips the cache.
    const [registered, latest] = await Promise.all([
      Actions.accessKey
        .getMetadata(client, {
          accessKey: accessKeyAddress,
          account: keyed.address,
        })
        .then(
          (metadata) =>
            !metadata.isRevoked &&
            Address.isEqual(metadata.address, accessKeyAddress),
          () => false,
        ),
      getBlockNumber(client, { cacheTime: 0 }).catch(() => undefined),
    ])
    // The chain holds the access key, whichever transaction registered it, so the next charge attaches
    // no key authorization, and waits for no turn.
    if (registered) landed(signed.serialized, () => Promise.resolve(true))
    if (!registered || latest === undefined) return false
    // A missing receipt proves nothing, since the receipt read can reach a node behind the one of
    // the registration read. A log of the registration names its transaction on any node. Once the
    // chain holds the access key, a transaction that attaches its key authorization never lands.
    // The log read names no upper block, so its node reads up to its own latest block, and a lower
    // height of another node drops no registration.
    const logs = await getContractEvents(client, {
      abi: Abis.accountKeychain,
      address: Addresses.accountKeychain,
      args: { account: keyed.address, publicKey: accessKeyAddress },
      eventName: 'KeyAuthorized',
      fromBlock:
        latest >= registrationBlocks ? latest - registrationBlocks + 1n : 0n,
    }).catch(() => undefined)
    // A node can answer a malformed log, which proves nothing.
    return (
      logs?.some(
        (log) =>
          typeof log.transactionHash === 'string' &&
          log.transactionHash.toLowerCase() !== signed.hash.toLowerCase(),
      ) ?? false
    )
  }

  /**
   * Returns {@link LimitError} for a charge whose transaction landed and reverted since the limit
   * that remained no longer covered it, such as after a concurrent charge of the same access key
   * spent the limit between the fill and the broadcast. Only a failed response or tool call reads the
   * receipt, and only a revert reads the limit. Returns `undefined` for a transaction that succeeded
   * or that the chain holds no receipt of, for another credential, and after a failed read.
   */
  async function reverted(
    receipt: Inclusion | undefined,
    charge: { amount: bigint; token: Address.Address } | undefined,
  ) {
    // Without signed limits, the access key spends any amount, so a revert is not of a limit.
    if (!keyed || !receipt || !charge || !limits) return undefined
    const settled = await receipt.read()
    if (!('receipt' in settled) || settled.receipt.status !== 'reverted')
      return undefined
    // A charge after the revert can spend the limit too, and does not explain the revert. So the read
    // names the block of the revert.
    const read = await Actions.accessKey
      .getRemainingLimit(getClient({ chainId }), {
        accessKey: keyed.accessKeyAddress,
        account: keyed.address,
        blockNumber: settled.receipt.blockNumber,
        token: charge.token,
      })
      .catch(() => undefined)
    if (!read || read.remaining >= charge.amount) return undefined
    return new LimitError({
      amount: formatUnits(charge.amount, 6),
      limit: formatUnits(read.remaining, 6),
      token: charge.token,
    })
  }

  /**
   * Returns `Accounts.AccessKeyRequiredError` for a refused credential of a proof whose access key
   * the chain holds revoked. A proof sends no transaction, so no node refuses the access key, and
   * the endpoint's refusal does not name the cause. Only a refused proof reads the access key.
   * Returns `undefined` for another credential or access key, a failed read, and an abort of
   * `options.signal`, so the endpoint's own answer stays.
   */
  async function unproven(
    serialized: string | undefined,
    options: { signal: AbortSignal | undefined },
  ) {
    if (!keyed || !serialized) return undefined
    try {
      const { payload } = Credential.deserialize<{ type?: unknown }>(serialized)
      if (payload.type !== 'proof') return undefined
    } catch {
      // A challenge can make the credential larger than the decoder accepts.
      return undefined
    }
    const metadata = await Signal.abortable(
      Actions.accessKey.getMetadata(getClient({ chainId }), {
        accessKey: keyed.accessKeyAddress,
        account: keyed.address,
      }),
      { signal: options.signal },
    ).catch(() => undefined)
    if (!metadata?.isRevoked) return undefined
    return new Accounts.AccessKeyRequiredError()
  }

  /**
   * Returns the amount, token, and transfers of a charge that the payer pays from its currency.
   * Returns `undefined` for another challenge, and for a charge that can swap, which spends another
   * token whose limit or balance the chain refuses, so the chain's error stands.
   */
  function charged(
    challenge: Parameters<typeof check>[0],
  ): Charged | undefined {
    const { intent, request } = challenge
    if (intent !== 'charge') return undefined
    if (swaps(challenge)) return undefined
    try {
      const amount = BigInt(String(request.amount ?? 0))
      // mppx sends the recipient's transfer first, for the amount that the splits leave, then the
      // transfer of each split.
      const splits = (
        (
          request.methodDetails as
            | { splits?: readonly { amount?: unknown }[] | undefined }
            | undefined
        )?.splits ?? []
      ).map((split) => BigInt(String(split.amount)))
      const rest = splits.reduce((sum, split) => sum - split, amount)
      return {
        amount,
        token: TempoAddress.resolve(
          String(request.currency) as TempoAddress.Address,
        ),
        transfers: [rest, ...splits],
      }
    } catch {
      return undefined
    }
  }

  /**
   * Returns {@link ChainError} for a request or tool call that offers Tempo charges only on other
   * chains, so mppx selected no offer. Returns `undefined` for any other request, such as one whose
   * selected subscription failed, so its own error stays.
   */
  function elsewhere(
    call: Turn,
    options: {
      /** The chain of an offer that names none. Defaults to Tempo testnet. */
      fallback?: number | undefined
    } = {},
  ) {
    const { fallback = tempoModerato.id } = options
    // A payer of the payment page alone also pays charges, so it reads the offers too.
    if (!(account || pay) || !call.offers) return undefined
    // An offer whose chain is not a number names no chain that the payer can compare.
    const chains = call.offers
      .filter((offer) => offer.method === 'tempo' && offer.intent === 'charge')
      .map((offer) => {
        const details = offer.request.methodDetails as
          | { chainId?: unknown }
          | undefined
        if (details?.chainId === undefined) return fallback
        return typeof details.chainId === 'number' ? details.chainId : undefined
      })
    if (chains.includes(undefined)) return undefined
    const requested = chains.find((id) => id !== chainId)
    if (requested === undefined || chains.includes(chainId)) return undefined
    return new ChainError({ chainId, intent: 'charge', requested })
  }

  /**
   * Returns {@link LimitError} for the chain's refusal of a charge within the signed limits, or of a
   * channel's deposit, that the spent limit does not cover, with the limit that is left. Only a
   * refusal reads the limit, so a payment that the chain takes sends no more requests. With
   * `options.mark`, or for a deposit, the read of the access key runs in the same round, and marks an
   * error whose access key the chain holds with part of the limit spent, so a retry reads the chain no more.
   * Returns `undefined` for any other error, and after a failed read of the limit.
   */
  async function spent(
    error: unknown,
    options: {
      /** The amount and token of the refused charge. Absent before the charge's challenge. */
      charge: { amount: bigint; token: Address.Address } | undefined
      /** The intent of the refused payment. Defaults to `'charge'`. */
      intent?: 'charge' | 'session' | undefined
      /** Whether the read of the limit reads the access key too, for a retry of `limit`. */
      mark: boolean
    },
  ) {
    const { charge } = options
    if (!keyed || !charge || !(error instanceof Error)) return undefined
    if (ExecutionError.from(error).errorName !== 'SpendingLimitExceeded')
      return undefined
    // A refusal of the fee payment, or of a spend in another token, is not the charge's.
    const named = Retry.refused(error)
    if (named === null) return undefined
    if (named && !Address.isEqual(named.token, charge.token)) return undefined

    const client = getClient({ chainId })
    const parameters = {
      accessKey: keyed.accessKeyAddress,
      account: keyed.address,
    }
    const [metadata, read] = await Promise.all([
      options.mark || options.intent === 'session'
        ? Actions.accessKey
            .getMetadata(client, parameters)
            .catch(() => undefined)
        : undefined,
      Actions.accessKey
        .getRemainingLimit(client, { ...parameters, token: charge.token })
        .catch(() => undefined),
    ])
    if (!read) return undefined
    const signed = limits?.find((entry) =>
      Address.isEqual(entry.token, charge.token),
    )
    // The chain reads 0 for an access key that it does not hold, which registers with its signed
    // limits. A charge above a signed limit rejects before its fill, so only a deposit reads this.
    const remaining = await (async () => {
      if (options.intent !== 'session' || read.remaining > 0n)
        return read.remaining
      // Without the access key, a limit of 0 can be a spent one or the one of an unheld access key.
      if (!metadata) return undefined
      const left = () =>
        Actions.accessKey
          .getRemainingLimit(client, { ...parameters, token: charge.token })
          .then(
            (value) => value.remaining,
            () => undefined,
          )
      if (Address.isEqual(metadata.address, keyed.accessKeyAddress)) {
        if (!signed) return 0n
        // The access key can register between the two reads. The chain holds it by now, so another read
        // returns what is left of its limit. If that read fails, the first one stands.
        return (await left()) ?? read.remaining
      }
      const limit = BigInt(signed?.limit ?? 0)
      if (limit < charge.amount) return limit
      // The signed limit covers the refused deposit, so the access key can have registered and spent
      // its limit since the first read of it. Only then another round reads both again.
      const [latest, remaining] = await Promise.all([
        Actions.accessKey
          .getMetadata(client, parameters)
          .catch(() => undefined),
        left(),
      ])
      return latest && Address.isEqual(latest.address, keyed.accessKeyAddress)
        ? remaining
        : limit
    })()
    if (remaining === undefined) return undefined
    // A limit that covers the charge refused another spend, such as network fees in the token.
    if (remaining >= charge.amount) return undefined
    const limited = new LimitError({
      amount: formatUnits(charge.amount, 6),
      cause: error,
      intent: options.intent,
      // The chain reads 0 for a token that no limit names.
      limit: signed || remaining > 0n ? formatUnits(remaining, 6) : undefined,
      token: charge.token,
    })
    // The chain registers an access key that it does not hold with its signed limits, so only an
    // access key that it holds can have spent part of a limit.
    if (
      signed &&
      metadata &&
      Address.isEqual(metadata.address, keyed.accessKeyAddress) &&
      remaining < BigInt(signed.limit)
    )
      Object.defineProperty(limited, limitSpent, {
        value: keyed.accessKeyAddress,
      })
    return limited
  }

  /**
   * Returns {@link BalanceError} for the node's refusal of `charge` for a balance of its currency
   * below its transfers, with the refusal as `cause`. Returns `undefined` for any other error, such
   * as an error of the endpoint, a refusal of another token or the fee token, or one without amounts.
   *
   * The node names only the first transfer that the balance does not cover, with the balance before
   * it. The transfers before it spent part of the balance, so the amount counts them.
   *
   * If several transfers have the refused amount, the refused one is unknown, so one read of the
   * balance selects it. If the read selects none, such as after a failed read or a change of the
   * balance, the first one gives the largest amount, which covers the whole charge. An abort of
   * `options.signal` during the read rejects with its reason.
   */
  async function insufficient(
    error: unknown,
    options: {
      charge: Charged | undefined
      /** The signal of the charge's request. Absent for a request without one. */
      signal?: AbortSignal | undefined
    },
  ) {
    const { charge, signal } = options
    // Only the node's refusal, which the transport marks, names the balance. An error of the
    // endpoint, such as an MCP tool's, can hold the same revert data.
    if (!charge || !(error instanceof Error)) return undefined
    if (classify(error)?.kind !== 'balance') return undefined

    // `InsufficientBalance(available, required, token)`. The endpoint names the currency, so only a
    // TIP-20 token's refusal of a transfer of the charge counts. Another contract's revert data is
    // its own.
    if (!charge.token.toLowerCase().startsWith(Retry.tip20Prefix))
      return undefined
    const decoded = ExecutionError.from(error)
    if (decoded.errorName !== 'InsufficientBalance') return undefined
    const [available, required, token] = decoded.args ?? []
    if (typeof available !== 'bigint' || typeof required !== 'bigint')
      return undefined
    if (
      typeof token !== 'string' ||
      !Address.validate(token, { strict: false }) ||
      !Address.isEqual(token, charge.token)
    )
      return undefined
    // The balance before the charge, for each transfer that the node can have refused: the balance
    // at the refusal, and the transfers before it. One pass keeps the sum of the transfers before.
    const balances: bigint[] = []
    let before = available
    for (const transfer of charge.transfers) {
      if (transfer === required) balances.push(before)
      before += transfer
    }
    // The Tempo Account whose balance pays the charge.
    const owner = account?.address ?? address
    const [first] = balances
    if (first === undefined || available >= required || !owner) return undefined

    const read =
      balances.length === 1
        ? undefined
        : await Signal.abortable(
            Actions.token
              .getBalance(getClient({ chainId }), {
                account: owner,
                // A TIP-20 token holds 6 decimals, so the read asks for none.
                decimals: 6,
                token: charge.token,
              })
              .then((result) => result.amount)
              .catch(() => undefined),
            { signal },
          )
    const balance = balances.find((entry) => entry === read) ?? first
    const amount = charge.amount - balance
    if (amount <= 0n) return undefined
    return new BalanceError({
      amount: formatUnits(amount, 6),
      cause: error,
      token: token as Address.Address,
    })
  }

  const created: mpp.Payer = {
    async fetch(input, request) {
      // No charge makes a malformed `maxAmount` valid, so the payer refuses it before any request.
      if (maxAmount !== undefined) assertMaxAmount(maxAmount)
      // The charge sends, and decides whether it can send again, from one read of its `init`.
      const init = request && Init.membersOf(request)
      const call: Turn = { body: init?.body }
      const tracked = { ...init, [turnOf]: call }
      const signal = SessionManager.signalOf(input, init)
      // A credential that the endpoint did not answer with success can still land, such as a
      // transaction that the endpoint broadcast before it failed. So its turn lasts until it expires,
      // and the next charge then finds the registration on the chain.
      const paying = mppx.fetch(input, tracked).catch((error: unknown) => {
        if (!call.sent) call.end?.()
        // The endpoint can settle the charge before the response is lost, so the chain tells whether
        // the transaction registered the access key. The next charge waits for that read, and not
        // for the turn. Nothing awaits it here, so the rejection waits for no request.
        else if (call.credential) record(call.credential)
        throw error
      })
      // mppx prepares a charge without the request's signal, and a stalled node holds its RPC
      // requests through Viem's retries, so an abort ends the wait at once. The turn stays until the
      // charge settles, since in `push` mode its transaction can be on its way to the node.
      let stopped = false
      const response = await Signal.abortable(paying, {
        reason: (aborted) => {
          stopped = true
          return Signal.aborted(aborted)
        },
        signal,
      }).catch(async (error: unknown) => {
        if (signal?.aborted)
          void paying.then(
            (late) => {
              if (late.ok || !call.sent) call.end?.()
              else if (call.credential) record(call.credential)
              late.body?.cancel().catch(() => undefined)
            },
            () => undefined,
          )
        // Viem wraps the reason of an abort before a signature in its own error.
        if (signal?.aborted && !call.sent) throw Signal.aborted(signal)
        // The abort ended the wait, so its reason is no refusal of the charge, also where it holds
        // the revert data of one.
        if (stopped) throw error
        // Only a request that sent no credential rejects with the reason of its abort.
        const unsent = { signal: call.sent ? undefined : signal }
        throw (
          elsewhere(call) ??
          (await Signal.abortable(
            spent(error, { charge: call.charge, mark: marks }),
            unsent,
          )) ??
          (await insufficient(error, { charge: call.charge, ...unsent })) ??
          refusal(error)
        )
      })
      if (response.ok || !call.sent) {
        call.end?.()
        return response
      }
      if (response.status === 402) {
        const revoked = await unproven(call.credential, { signal })
        if (revoked) {
          // The refusal is not the app's, so its body buffers nothing.
          void response.body?.cancel().catch(() => undefined)
          throw revoked
        }
      }
      const receipt = call.credential
        ? receiptOf(call.credential, { pushed: call.signed })
        : undefined
      // Another instance on the store can register the access key while this charge carries its
      // key authorization, so the endpoint's broadcast fails. The first transaction never lands
      // then, so the charge sends once more, without the key authorization.
      const resends =
        !(init as { [resent]?: boolean | undefined } | undefined)?.[resent] &&
        // A resend replays each payment of the request, so only a request that sent one credential
        // sends again.
        call.credentials === 1 &&
        resendable(input, init)
      /** Settles with `read`, or cancels the failed response and rejects once the request aborts. */
      const until = <value>(read: Promise<value>) =>
        Signal.abortable(read, { signal }).catch((error: unknown) => {
          void response.body?.cancel().catch(() => undefined)
          // A request that can send again recorded no registration yet, so the next charge waits
          // for the read of it, and not for the turn.
          if (resends && call.credential) record(call.credential)
          throw error
        })
      if (
        resends &&
        call.credential &&
        (await until(superseded(call.credential)))
      ) {
        // The failed response is not the app's, so its body buffers nothing.
        void response.body?.cancel().catch(() => undefined)
        return created.fetch(input, {
          ...init,
          [resent]: true,
        } as RequestInit)
      }
      // A concurrent charge of the access key can spend the limit after this charge's fill, so its
      // transaction lands and reverts, and the endpoint fails. The charge then rejects as one above
      // the limit that remains does before its signature.
      // A request that cannot send again, such as a `Request` whose body the app read, read no
      // registration above, so the next charge waits for this read, as after a lost response.
      if (!resends && call.credential) record(call.credential)
      const limited = await until(reverted(receipt, call.charge))
      if (limited) {
        // The failed response is not the app's, so its body buffers nothing.
        void response.body?.cancel().catch(() => undefined)
        throw limited
      }
      return response
    },
    mcp(client) {
      if (!account) throw new SubscriptionOnlyError()
      // No charge makes a malformed `maxAmount` valid, so the payer refuses it before any call.
      if (maxAmount !== undefined) assertMaxAmount(maxAmount)
      return {
        async callTool(params, resultSchema, options) {
          // The credential of the call's payment, whose transaction the receipt reports.
          let credential: string | undefined
          // The number of credentials that the call sent.
          let credentials = 0
          // The charge of the call, which a spent limit's refusal names.
          let current: ReturnType<typeof charged>
          // The tool's latest answer, whose offers mppx selects from.
          let answer: Answer | undefined
          // mppx creates the credential without the call's signal, so the call's own account reads
          // it and the expiry, as `signer` describes.
          const signal = options?.signal
          // mppx replaces the `callTool` of the client that it wraps, so it wraps a copy of the
          // method, and the app's client stays unchanged.
          const paid = McpClient.wrap(
            {
              callTool: async (
                ...parameters: Parameters<typeof client.callTool>
              ) => {
                // In `push` mode, mppx sends the paid call once the transaction's broadcast settles,
                // which can follow the abort, so a client that ignores the signal runs no tool.
                if (signal?.aborted) throw Signal.aborted(signal)
                try {
                  const result = await client.callTool(...parameters)
                  answer = answerOfResult(result)
                  return result
                } catch (error) {
                  answer = answerOfError(error)
                  throw error
                }
              },
            },
            {
              methods: charge.map((method) => ({
                ...method,
                createCredential: async (
                  parameters: Parameters<typeof method.createCredential>[0],
                ) => {
                  if (signal?.aborted) throw Signal.aborted(signal)
                  credential = await method.createCredential({
                    ...parameters,
                    context: {
                      ...parameters.context,
                      account: signer(keyed ?? account, {
                        challenge: parameters.challenge,
                        signal,
                      }),
                    },
                  })
                  credentials++
                  credited = true
                  return credential
                },
              })),
              // A tool offers only charges, which the payer's order takes as for `fetch`, so an empty
              // order pays nothing.
              orderChallenges: async (candidates) =>
                (await (orderChallenges
                  ? orderChallenges(candidates)
                  : payable(candidates))) as typeof candidates,
            },
          )
          const send = () =>
            paid.callTool(params, resultSchema, {
              ...options,
              onPaymentRequired: async (challenge) => {
                await check(challenge, { select: credentials === 0, signal })
                current = charged(challenge)
                return true
              },
            })
          // Another instance on the store can register the access key while this charge carries its
          // key authorization, so the server's broadcast fails. The first transaction never lands
          // then, so the call sends once more, without the key authorization. Only a call that sent
          // one credential sends again, as for `fetch`. A credential of the app's own counts too.
          const resends = async () => {
            if (credential === undefined || credentials !== 1) return false
            if (params._meta?.[PaymentMcp.credentialMetaKey] !== undefined)
              return false
            if (!(await Signal.abortable(superseded(credential), { signal })))
              return false
            // The session can end during the reads, so the call checks it again before it sends.
            await verify?.({ signal })
            return true
          }
          const paying = send().then(
            // The MCP SDK's server answers a failed broadcast as a result.
            async (result) =>
              result.isError &&
              result.receipt?.status !== 'success' &&
              (await resends())
                ? send()
                : result,
            async (error: unknown) => {
              if (await resends()) return send()
              throw error
            },
          )
          // An abort ends the wait at once, also while a stalled node holds the charge's RPC requests,
          // as for `fetch`.
          const result = await Signal.abortable(paying, { signal }).catch(
            async (error: unknown) => {
              // A client that ignores the signal can still return the receipt of the charge.
              if (signal?.aborted)
                void paying.then(
                  (late) => {
                    if (credential && late.receipt?.status === 'success')
                      record(credential)
                  },
                  () => undefined,
                )
              // Viem wraps the reason of an abort before a signature in its own error.
              if (signal?.aborted) throw Signal.aborted(signal)
              // mppx's error for offers that no method pays names the answer as its `cause`. Any other
              // error is of the client or the app, so it stays.
              const unselected =
                error instanceof Error &&
                answer !== undefined &&
                error.cause === answer.cause
              // An abort during the reads below skips the read of the receipt, so the chain tells
              // whether the transaction registered the access key.
              const stop = (reason: unknown): never => {
                if (credential) record(credential)
                throw reason
              }
              throw (
                // Once the access key signed a charge, a later charge's chain is not the failure. mppx
                // signs a charge without a chain on the payer's chain.
                (!credential && unselected
                  ? elsewhere({ offers: answer?.offers }, { fallback: chainId })
                  : undefined) ??
                (await Signal.abortable(
                  spent(error, { charge: current, mark: false }),
                  { signal },
                ).catch(stop)) ??
                (await insufficient(error, { charge: current, signal }).catch(
                  stop,
                )) ??
                // A server can charge the call again, and a refusal of that charge is not the failure
                // of the charge before it.
                (credential && error === answer?.cause
                  ? await Signal.abortable(
                      reverted(
                        receiptOf(credential, { pushed: true }),
                        current,
                      ),
                      { signal },
                    )
                  : undefined) ??
                refusal(error)
              )
            },
          )
          if (!credential) return result
          if (result.receipt?.status === 'success') {
            record(credential)
            return result
          }
          // The MCP SDK's server answers a failed broadcast as a result. A concurrent charge can
          // spend the limit after this charge's fill, so its transaction reverts, as for `fetch`.
          const limited = result.isError
            ? await Signal.abortable(
                reverted(receiptOf(credential, { pushed: true }), current),
                { signal },
              )
            : undefined
          if (limited) throw limited
          return result
        },
      }
    },
    session: (parameters = {}) => {
      if (!account) throw new SubscriptionOnlyError()
      if (
        parameters.allowedChainIds &&
        !parameters.allowedChainIds.includes(chainId)
      )
        throw new RangeError(
          `The session excludes payer chain ${chainId}. Include chain ${chainId} in allowedChainIds.`,
        )
      const deposit = maxDepositOf(parameters, { fallback: maxDeposit })
      const resolver = parameters.resolveAccount ?? resolveAccount
      const order: NonNullable<
        Mppx.create.Config<
          readonly [ReturnType<typeof tempo.session>]
        >['orderChallenges']
      > = (candidates) => {
        const chains = candidates.map(
          ({ challenge }) =>
            (
              challenge.request.methodDetails as
                | { chainId?: unknown }
                | undefined
            )?.chainId,
        )
        const matching = candidates.filter(
          (_, index) =>
            chains[index] === undefined || chains[index] === chainId,
        )
        if (matching.length || !candidates.length) return matching
        const requested = chains.find(
          (value) =>
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value > 0,
        )
        if (typeof requested !== 'number')
          throw new TypeError(
            'Invalid session chain ID. Supply a positive integer chain ID.',
          )
        throw new ChainError({ chainId, intent: 'session', requested })
      }
      function withOrder(init?: RequestInit): typeof order {
        const select = (
          init as (RequestInit & { orderChallenges?: typeof order }) | undefined
        )?.orderChallenges
        return async (candidates) => {
          const ordered = select
            ? await order(await select(candidates))
            : await payable(await order(candidates), {
                autoSwap: parameters.autoSwap,
                pinned: true,
              })
          // mppx orders the offers of each challenge before it opens a channel or signs a voucher.
          // The chain's policy and an empty list throw their own errors first.
          if (ordered.length > 0) assertRepeatable(init?.body)
          return ordered
        }
      }
      function orderedInit<init extends RequestInit | undefined>(init: init) {
        return new Proxy(
          { ...init, orderChallenges: withOrder(init) },
          {
            get(target, property, receiver) {
              return Object.hasOwn(target, property)
                ? Reflect.get(target, property, receiver)
                : init && Reflect.get(init, property, init)
            },
          },
        )
      }
      // mppx exposes chain-policy failures as plain errors; preserve all other failures. The node's
      // refusal of a channel's deposit for the balance names what the account lacks, since the
      // deposit is one transfer. Its refusal for the access key's limit names no amount, so the
      // amount comes from the refused transaction. Only the node's refusal, which the transport
      // marks, counts.
      // Each request, stream, and top-up rejects here, also the iteration of a stream, so a refusal of
      // the access key rejects as for `fetch`.
      const refused = async (
        error: unknown,
        options: { signal?: AbortSignal | null | undefined } = {},
      ): Promise<never> => {
        const requested =
          error instanceof Error &&
          /^Chain ID not allowed: (\d+)\.$/.exec(error.message)?.[1]
        if (requested)
          throw new ChainError({
            chainId,
            intent: 'session',
            requested: Number(requested),
          })
        const failure = classify(error)
        if (failure?.kind === 'balance' && failure.amount && failure.token)
          throw new BalanceError({
            amount: failure.amount,
            cause: error,
            token: failure.token,
          })
        const limited =
          failure?.kind === 'limit'
            ? await Signal.abortable(
                spent(error, {
                  charge: depositOf(error),
                  intent: 'session',
                  mark: false,
                }),
                { signal: options.signal ?? undefined },
              )
            : undefined
        throw limited ?? accessKeyRequired(error)
      }
      const inherited = identity ? mppx.fetch : fetch_observed
      const manager = tempo.session.manager({
        ...(autoSwap !== undefined ? { autoSwap } : {}),
        ...parameters,
        // Without a `fetch` of the call, the manager inherits the identity provers of the payer's
        // mppx fetch, whose requests `fetch_observed` sends too.
        fetch: parameters.fetch ? observe(parameters.fetch) : inherited,
        // An absent `maxDeposit` of the call keeps the payer's, so the manager holds the value
        // that a guest session's check read.
        ...(deposit !== undefined ? { maxDeposit: deposit } : {}),
        account,
        allowedChainIds: [chainId],
        getClient,
        // The wrapped hook replaces the raw hook of `parameters`, so no hook selects another signer.
        resolveAccount: resolver ? resolved(resolver) : undefined,
      })
      return Object.create(manager, {
        fetch: {
          value: (input: RequestInfo | URL, init?: RequestInit) => {
            const options = orderedInit(init)
            const signal = SessionManager.signalOf(input, init)
            return manager
              .fetch(input, options)
              .catch((error: unknown) => refused(error, { signal }))
          },
        },
        sse: {
          value: (
            input: Parameters<mpp.SessionManager['sse']>[0],
            init?: Parameters<mpp.SessionManager['sse']>[1],
          ) => {
            const options = orderedInit(init)
            const signal = SessionManager.signalOf(input, init)
            return manager
              .sse(input, options)
              .then((stream) =>
                (async function* () {
                  try {
                    yield* stream
                  } catch (error) {
                    await refused(error, { signal })
                  }
                })(),
              )
              .catch((error: unknown) => refused(error, { signal }))
          },
        },
        topUp: {
          value: (amount: string | bigint) =>
            manager.topUp(amount).catch(refused),
        },
        ws: {
          value: (...args: Parameters<mpp.SessionManager['ws']>) =>
            manager
              .ws(...args)
              .catch((error: unknown) =>
                refused(error, { signal: args[1]?.signal }),
              ),
        },
      }) as mpp.SessionManager
    },
  }
  return created
}

declare namespace payable {
  type Options = {
    /** The `autoSwap` of a session manager. Defaults to the payer's. */
    autoSwap?: mpp.AutoSwap | undefined
    /** Whether the access key never changes, as a session manager's. Defaults to `false`. */
    pinned?: boolean | undefined
  }
}

/** The latest answer of an MCP tool, with the offers that mppx reads from it. */
type Answer = {
  /** The error or result of the tool, which mppx sets as the `cause` of its own error. */
  cause: unknown
  /** The offers of the answer. Absent for an answer that asks for no payment. */
  offers: readonly Challenge.Challenge[] | undefined
}

/** Returns the answer of an MCP tool that threw, whose offers are in the error's `data`. */
function answerOfError(cause: unknown): Answer {
  return {
    cause,
    offers: McpClient.isPaymentRequiredError(cause)
      ? cause.data.challenges
      : undefined,
  }
}

/** Returns the answer of an MCP tool that resolved, whose offers are in the result's `_meta`. */
function answerOfResult(cause: {
  _meta?: Record<string, unknown> | undefined
}): Answer {
  const required = cause._meta?.[PaymentMcp.paymentRequiredMetaKey] as
    | { challenges?: readonly Challenge.Challenge[] | undefined }
    | undefined
  return { cause, offers: required?.challenges }
}

/** The receipt read of a charge's transaction, which settles once. */
type Inclusion = {
  /** Reads the receipt, once. A later call returns the same read. */
  read: () => Promise<Inclusion.Settled>
}

declare namespace Inclusion {
  /** The receipt, or the read's error, such as `TransactionReceiptNotFoundError`. */
  type Settled =
    | { error: unknown }
    | { receipt: Pick<TransactionReceipt, 'blockNumber' | 'status'> }
}

/** The most reverted receipts that an instance holds for its failed charges. */
const revertsLimit = 100

/** The reverted receipt of each transaction that a client sent, by its hash. */
type Reverts = Map<Hex.Hex, Pick<TransactionReceipt, 'blockNumber' | 'status'>>

/**
 * Returns `transport`, which adds to `options.reverts` each transaction that reverts in the answer
 * of `eth_sendRawTransactionSync`, so a failed charge reads its receipt no second time.
 */
function reverting(
  transport: Transport,
  options: { reverts: Reverts },
): Transport {
  const { reverts } = options
  return (parameters) => {
    const instance = transport(parameters)
    return {
      ...instance,
      async request(args, options) {
        const result: unknown = await instance.request(args, options)
        if (args.method === 'eth_sendRawTransactionSync') {
          const receipt = result as Partial<RpcTransactionReceipt> | null
          if (
            receipt?.status === '0x0' &&
            receipt.blockNumber &&
            receipt.transactionHash
          ) {
            // An endpoint can accept the payment, and nothing then reads the receipt, so the oldest
            // goes first.
            if (reverts.size >= revertsLimit)
              reverts.delete(reverts.keys().next().value!)
            reverts.set(receipt.transactionHash, {
              blockNumber: BigInt(receipt.blockNumber),
              status: 'reverted',
            })
          }
        }
        return result
      },
    } as ReturnType<Transport>
  }
}

/**
 * Returns the hash of the transaction that a `push` charge's credential names. Returns `undefined`
 * for any other credential.
 */
function pushedHash(serialized: string) {
  try {
    // The payer serialized the credential itself. A challenge can make it larger than mppx decodes,
    // so this reads only the payload.
    const { payload } = JSON.parse(
      Base64.toString(serialized.slice(serialized.indexOf(' ') + 1)),
    ) as { payload: { hash?: Hex.Hex | undefined; type: string } }
    return payload.type === 'hash' ? payload.hash : undefined
  } catch {
    return undefined
  }
}

/**
 * Returns the signed transaction of a charge's credential, with the hash of the transaction that
 * lands and its key authorization. Only a canonical, sender-signed 0x76 envelope that awaits no fee
 * payer names the hash of the transaction that lands, as mppx derives it. A fee payer's signature,
 * such as of a 0x78 envelope, gives the transaction that lands another hash. Returns `undefined`
 * for any other credential, and for a malformed one.
 */
function transaction(serialized: string) {
  try {
    const { payload } = Credential.deserialize<{
      signature?: string | undefined
      type: string
    }>(serialized)
    if (payload.type !== 'transaction' || !payload.signature) return undefined
    const signed = payload.signature as TxEnvelopeTempo.Serialized
    if (!signed.startsWith(TxEnvelopeTempo.serializedType)) return undefined
    const envelope = TxEnvelopeTempo.deserialize(signed)
    if (!envelope.signature) return undefined
    if (envelope.feePayerSignature === null) return undefined
    if (TxEnvelopeTempo.serialize(envelope) !== signed) return undefined
    return {
      hash: Hash.keccak256(signed),
      keyAuthorization: envelope.keyAuthorization,
      serialized: signed,
    }
  } catch {
    return undefined
  }
}

/**
 * Throws for a body of `init` that reads once, since the paid retry would throw, or send no body,
 * after the payment.
 */
function assertRepeatable(body: unknown) {
  if (readsOnce(body))
    throw new TypeError(
      'Unrepeatable body: the paid retry sends the body again, and a stream or an iterator reads once. Pass a string, a `Blob`, or a `Request`.',
    )
}

/**
 * Returns whether a body of `init` reads once: a stream, or an async iterable, such as a generator
 * or a Node stream, which the `fetch` of Node and of Workers takes too.
 */
function readsOnce(body: unknown) {
  if (typeof body !== 'object' || body === null) return false
  // A `Blob` reads again, also one that carries more members.
  if (typeof Blob !== 'undefined' && body instanceof Blob) return false
  // The shape decides, since a stream of a polyfill, of another realm, or of React Native fails
  // `instanceof`.
  if (typeof (body as { getReader?: unknown }).getReader === 'function')
    return true
  // An async iterable can return one shared iterator for each read, which nothing tells apart.
  return Symbol.asyncIterator in body
}

/**
 * Returns whether mppx can copy a request for the identity's resend without a copy of a stream. The
 * body of a `Request` is a stream that a copy holds in memory, so only a body of `init` copies.
 */
function copyable(input: RequestInfo | URL, init?: { body?: unknown }) {
  if (!resendable(input, init)) return false
  // A null or absent `init.body` keeps the body of the `Request`.
  if (init?.body !== undefined && init.body !== null)
    return Api.resendable(init.body as RequestInit['body'])
  // A `Request` or a stream of another realm, such as of an iframe, fails `instanceof`, so the shape
  // of its body decides.
  const body =
    typeof input === 'object' && 'body' in input ? input.body : undefined
  return typeof body?.getReader !== 'function'
}

/**
 * Returns whether mppx can copy a request of a session manager for the identity's resend. A copy of a
 * `Blob` or a `File`, also in a `FormData`, holds the whole upload in memory, and the `Request` of
 * React Native reads an empty body as it copies it.
 */
function repeatable(
  input: RequestInfo | URL,
  init?: { body?: unknown; method?: string | undefined },
) {
  if (!copyable(input, init)) return false
  const body = init?.body
  // The `Request` of React Native does not expose its body, so any that can hold one can be empty.
  const opaque =
    (body === undefined || body === null) &&
    input instanceof Request &&
    !Reflect.has(input, 'body') &&
    !/^(?:get|head)$/i.test(init?.method ?? input.method)
  if (body === '' || opaque) {
    const request = new Request('https://localhost', {
      body: '',
      method: 'POST',
    })
    request.clone()
    return !request.bodyUsed
  }
  const blob = (value: unknown) =>
    typeof (value as Partial<Blob> | null | undefined)?.stream === 'function'
  // The `FormData` of React Native lists no values, so one goes out once.
  if (typeof FormData !== 'undefined' && body instanceof FormData)
    return (
      typeof (body as Partial<FormData>).values === 'function' &&
      ![...body.values()].some(blob)
    )
  return !blob(body)
}

/**
 * Returns whether a request can send again. mppx sends a copy of a `Request`, so only a body of
 * `init` that reads once, or a `Request` that the app read, cannot.
 */
function resendable(input: RequestInfo | URL, init?: { body?: unknown }) {
  return !readsOnce(init?.body) && !(input instanceof Request && input.bodyUsed)
}

/**
 * Returns the balance failure of a subscription's {@link BalanceError} in `error` or its causes,
 * which names the amount and token that the deposit page asks for. Returns `undefined` without it.
 * A charge's error holds the node's refusal as `cause`, which the retry reads itself, so an error
 * of another payer, such as the payer of the `fetch` option, opens no deposit page of this one.
 */
function shortfall(error: unknown): Retry.Failure | undefined {
  const seen = new Set<unknown>()
  let current = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    if (current instanceof BalanceError && current.cause === undefined)
      return { amount: current.amount, kind: 'balance', token: current.token }
    seen.add(current)
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

/**
 * Returns `chain`, whose preparation of a transaction ends at the node's refusal of a fill for an
 * access key that it holds revoked. A revoked access key never registers again, so Viem's own
 * preparation would read the nonce and the fees, then the node would refuse its estimate too.
 */
function settled(
  chain: Chain,
  payments: viem.Registrations['payments'],
): Chain {
  const prepare = (chain as { prepareTransactionRequest?: unknown })
    .prepareTransactionRequest
  if (!Array.isArray(prepare)) return chain
  // Viem types the hook's request by the chain's formatters, which a plain chain does not hold.
  const [fn, options] = prepare as unknown as readonly [
    (request: unknown, args: { error?: unknown; phase: string }) => unknown,
    unknown,
  ]
  const formatter = chain.formatters?.transactionRequest
  return {
    ...chain,
    // Only the formatter sees both the request's signer and the RPC object. Keep the payment
    // identity off the wire and out of the transaction that the access key signs.
    ...(formatter && {
      formatters: {
        ...chain.formatters,
        transactionRequest: {
          ...formatter,
          format(request: { account?: object }, action?: string) {
            const rpc = formatter.format(request, action)
            const payment = request.account && payments.get(request.account)
            if (payment) payments.set(rpc, payment)
            return rpc
          },
        },
      },
    }),
    prepareTransactionRequest: [
      (request: unknown, args: { error?: unknown; phase: string }) => {
        if (
          args.phase === 'afterFillTransactionError' &&
          args.error instanceof Error &&
          ExecutionError.from(args.error).errorName === 'KeyAlreadyRevoked'
        )
          throw args.error
        return fn(request, args)
      },
      options,
    ],
  } as Chain
}

/**
 * Returns `Accounts.AccessKeyRequiredError` for the chain's refusal of a charge whose access key it
 * holds revoked or expired, or does not hold, as `accounts.pay` does, with the refusal as `cause`:
 * after a revocation on Tempo ID's connections page, or on a device whose clock is behind the
 * chain's. Returns any other error as it is.
 */
function accessKeyRequired(error: unknown) {
  // A Viem copy other than this package's, such as mppx's own, builds the refusal, so any error
  // decodes.
  if (!(error instanceof Error)) return error
  if (!Retry.refusesAccessKey(error)) return error
  return new Accounts.AccessKeyRequiredError({ cause: error })
}

/**
 * Returns the error that a subscription's dialog threw, such as `Accounts.RequestError` for a denial,
 * in place of Viem's `UnknownRpcError`, which wraps it in the transport. Returns the
 * `Accounts.SignedOutError` or `Accounts.AccessKeyRequiredError` of the charge account's check in
 * place of Viem's error of the action that signs, such as `TransactionExecutionError` in push mode.
 * Returns any other error as it is.
 */
function refusal(error: unknown) {
  if (!(error instanceof BaseError)) return error
  const checked = error.walk(
    (cause) =>
      cause instanceof Accounts.AccessKeyRequiredError ||
      cause instanceof Accounts.SignedOutError,
  )
  if (
    checked instanceof Accounts.AccessKeyRequiredError ||
    checked instanceof Accounts.SignedOutError
  )
    return checked
  const wrapped = error.walk((cause) => cause instanceof UnknownRpcError)
  if (!(wrapped instanceof UnknownRpcError)) return error
  if (wrapped.cause instanceof Error && !(wrapped.cause instanceof BaseError))
    return wrapped.cause
  return error
}
