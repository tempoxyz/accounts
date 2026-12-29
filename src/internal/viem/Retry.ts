/**
 * The retry of a client's actions, and of the `mpp` plugin's payments, after the node refuses a
 * transaction that the session's access key sends, once a screen fixes the failure: a balance below the transaction's need, a spent limit, or
 * an access key that the chain does not hold. A failure counts only when the node refused the
 * transaction before it took it, so a retry never sends one transaction twice. A transaction that
 * the account cannot sign, without an access key on the chain, counts too, since none left the page.
 * An action that sends several transactions retries only before the node takes its first one.
 * @module
 */
import { Address, Value } from 'ox'
import { SignatureEnvelope, TokenId } from 'ox/tempo'
import {
  type BaseError,
  decodeFunctionData,
  encodeErrorResult,
  ExecutionRevertedError,
  formatUnits,
  type Hex,
  RpcRequestError,
  type Transport,
} from 'viem'
import { Abis, ExecutionError } from 'viem/tempo'
import { type ActorRefFrom, assign, createActor, setup, waitFor } from 'xstate'
import { RequestError } from '../../Accounts.js'
import type * as Session from '../../Session.js'
import * as FeeAllowance from '../FeeAllowance.js'
import * as Signal from '../Signal.js'
import type { TempoAccount } from '../TempoAccount.js'

/** What a failure needs before its transaction can send again. */
export type Failure =
  | {
      /** The chain does not hold the access key: absent, expired, or revoked. */
      kind: 'accessKey'
      /**
       * Whether the account signed no transaction, since it holds no signer on the chain. Absent for
       * a refusal of the node.
       */
      unsigned?: true | undefined
    }
  | {
      /** The balance of a token is below the transaction's need. */
      kind: 'balance'
      /** The amount that the account lacks, as a decimal string. Absent when the error names none. */
      amount?: string | undefined
      /**
       * The balance that the transaction needs, as a decimal string. Absent when the error names
       * only the amount that the account lacks, or none.
       */
      required?: string | undefined
      /** The token's address. Absent when the error names none, such as for the fee token. */
      token?: `0x${string}` | undefined
    }
  | {
      /** The access key's spending limit is below the transaction's amount. */
      kind: 'limit'
      /** The transfer that also pays its fee, when the prepared transaction exhausted its limit. */
      preflight?: Spend | undefined
      /**
       * The address of the access key that a read of the refusal found on the chain with part of a
       * limit spent, so the retry reads the chain no more for that access key. Absent before a read.
       */
      spent?: `0x${string}` | undefined
    }

/** The kind of a failure. */
export type Kind = Failure['kind']

/** The spend of a call that a spending limit refused. */
export type Spend = {
  /** The amount, in the base units of the token. */
  amount: bigint
  /** The token's address. */
  token: Address.Address
}

/**
 * Ends a hold of {@link resends}, such as that of a send after a fix. A second call changes
 * nothing. Passing unconfirmed transaction hashes records their pending spend until confirmed.
 */
export type Release = (pending?: readonly Hex[]) => void

/**
 * The hold returned by a retry fix: either the release callback alone, or an object that also
 * binds the next send to a specific account (such as the access key that the fix granted).
 */
export type Held =
  | Release
  | {
      /** The bound account that the next send uses, such as the access key that a fix granted. */
      account?: unknown
      /** Ends the hold once the next send settles. */
      release: Release
    }

/** An unconfirmed async send recorded on an access key until its transaction receipt lands. */
export type PendingSpend = {
  /** The spend amount in base units, when known. Absent for an opaque call. */
  amount?: bigint | undefined
  /** When the unconfirmed send was recorded, in milliseconds. */
  at: number
  /** The transaction hash returned by `eth_sendRawTransaction`. */
  hash: Hex
  /** The token address of the spend, when known. */
  token?: Address.Address | undefined
}

/** The transactions that one transport of a retry sent, which the calls of its clients read. */
type Sent = {
  /** Returns the total count of async transactions whose hash the node returned. */
  asyncCount: () => number
  /** Returns the async transaction hashes returned since `index`. */
  asyncSince: (index: number) => readonly Hex[]
  /** The transactions that wait for the node's answer. */
  pending: ReadonlySet<Promise<unknown>>
  /** Returns the count of the transactions that the node took, or may have taken. */
  taken: () => number
}

/**
 * The network fees that a limit of the fee token pays besides a call: a fee allowance, in the base
 * units of a TIP-20 token, which holds 6 decimals.
 */
export const fees = Value.from(FeeAllowance.amount, 6)

/**
 * The prefix of every TIP-20 token's address. No contract runs at such an address, so only the
 * token's own code reverts there.
 */
export const tip20Prefix = '0x20c000000000000000000000'

/** The requests whose refusal means that the node took no transaction. */
const sends = new Set([
  'eth_estimateGas',
  'eth_fillTransaction',
  'eth_sendRawTransaction',
  'eth_sendRawTransactionSync',
])

/** The requests that hand the node a signed transaction, which it takes unless it refuses them. */
const takes = new Set(['eth_sendRawTransaction', 'eth_sendRawTransactionSync'])

/** The kind of each recognized error name. */
const kinds = {
  // The chain's clock passed the expiry of an access key that the transaction authorizes, such as
  // on a device whose clock runs behind, so the device reads the access key as live.
  ExpiryInPast: 'accessKey',
  InsufficientBalance: 'balance',
  InsufficientFeeTokenBalance: 'balance',
  KeyAlreadyRevoked: 'accessKey',
  KeyExpired: 'accessKey',
  KeyNotFound: 'accessKey',
  SpendingLimitExceeded: 'limit',
} as const satisfies Record<string, Kind>

/**
 * The actions that send no transaction, such as a preflight `estimateGas` or `fillTransaction`,
 * whose refusals reject as they are.
 */
const reads = /^(call|createAccessList|estimate|fill|prepare|simulate)/

/**
 * The actions that sign a message or typed data, and send no transaction, so a missing access key
 * rejects them as it is, without a sign-in for an access key.
 */
const messages = /^sign(Message|TypedData)$/

/**
 * Creates the retry of one plugin instance, whose transport marks the refusals that its wrapped
 * clients retry.
 */
export function create(): create.ReturnType {
  // A transport marks a node refusal with true. A local refusal records the actual fee-paying spend.
  const refused = new WeakMap<object, true | Spend>()
  // The transactions that each transport sent, by the transport that `transport` returned.
  const transports = new WeakMap<Transport, Sent>()

  /** Returns the mark of the refusal in the cause chain of `error`. */
  function marked(error: unknown) {
    const seen = new Set<unknown>()
    let current = error
    while (current && typeof current === 'object' && !seen.has(current)) {
      const mark = refused.get(current)
      if (mark) return mark
      seen.add(current)
      current = (current as { cause?: unknown }).cause
    }
    return undefined
  }

  /** Returns the error of a marked refusal, or `undefined` without one. */
  function refusal(error: unknown, mark = marked(error)) {
    if (!mark) return undefined
    if (mark !== true) return { errorName: 'SpendingLimitExceeded' }
    const name = bare(error)
    if (name) return { errorName: name }
    return ExecutionError.from(error as Error)
  }

  function classify(error: unknown): Failure | undefined {
    // The client's account refuses to sign a transaction without an access key on the chain, so
    // no transaction left the page.
    if (unsigned(error)) return { kind: 'accessKey', unsigned: true }
    // The page refuses a transaction of an expired access key before the request, so no node answered.
    if (named(error, { name: 'Plugins.viem.AccessKeyExpiredError' }))
      return { kind: 'accessKey' }
    const mark = marked(error)
    if (!mark) return undefined
    if (mark !== true) return { kind: 'limit', preflight: mark }
    const decoded = refusal(error, mark)
    if (!decoded || !(decoded.errorName in kinds)) return undefined
    const kind = kinds[decoded.errorName as keyof typeof kinds]
    if (kind !== 'balance') return { kind }
    // `InsufficientBalance(available, required, token)`. TIP-20 tokens hold 6 decimals.
    const args = (decoded as { args?: readonly unknown[] | undefined }).args
    const [available, required, token] = args ?? []
    if (typeof available !== 'bigint' || typeof required !== 'bigint')
      return { kind }
    return {
      amount: formatUnits(required - available, 6),
      kind,
      required: formatUnits(required, 6),
      token: token as `0x${string}`,
    }
  }

  function transport(value: Transport): Transport {
    // The count of the transactions that the node took, or may have taken, through the transport. A
    // wrapped call reads it at its start and at its failure, so it retries only without a change.
    let taken = 0
    // Async transaction hashes returned by `eth_sendRawTransaction` before block inclusion.
    const asyncHashes: Hex[] = []
    let asyncBase = 0
    // The transactions that the transport sent, and that wait for the node's answer.
    const pending = new Set<Promise<unknown>>()

    const wrapped: Transport = (parameters) => {
      const instance = value(parameters)

      /** Sends a request to the node, marks a refusal, and counts a transaction that it took. */
      async function send(
        ...request: Parameters<typeof instance.request>
      ): Promise<unknown> {
        const [args] = request
        try {
          const result = await instance.request(...request)
          if (takes.has(args.method)) {
            taken++
            if (
              args.method === 'eth_sendRawTransaction' &&
              typeof result === 'string' &&
              /^0x[0-9a-f]{64}$/i.test(result)
            ) {
              asyncHashes.push(result as Hex)
              if (asyncHashes.length > 128) {
                asyncHashes.shift()
                asyncBase++
              }
            }
          }
          return result
        } catch (error) {
          const refusal =
            sends.has(args.method) &&
            typeof (error as { code?: unknown } | null)?.code === 'number' &&
            !(args.method === 'eth_sendRawTransactionSync' && timeout(error))
          if (refusal) refused.set(error as object, true)
          // Viem skips the error hook when it fills again without the authorization. A revert
          // ends that fill before the fallback estimate. Keep the marked refusal in its own cause
          // chain, not on the account that concurrent payments share.
          if (
            refusal &&
            args.method === 'eth_fillTransaction' &&
            Array.isArray(args.params)
          ) {
            const transaction = args.params[0] as
              | { keyAuthorization?: unknown; keyId?: unknown }
              | undefined
            if (
              typeof transaction?.keyId === 'string' &&
              !transaction.keyAuthorization &&
              (bare(error) ?? ExecutionError.from(error as Error).errorName) ===
                'KeyAlreadyRevoked'
            )
              // The transport can come from another copy of Viem, whose errors extend its own class.
              throw new ExecutionRevertedError({ cause: error as BaseError })
          }
          // A transaction whose request fails without a refusal, such as one whose answer did not
          // arrive, can be one that the node took.
          if (!refusal && takes.has(args.method)) taken++
          throw error
        }
      }

      return {
        ...instance,
        request(args, options) {
          const answer = send(args, options)
          if (!takes.has(args.method)) return answer
          // The count holds the transaction before `pending` drops it, so a call that waits for
          // the answer reads a count with it.
          pending.add(answer)
          return answer.finally(() => pending.delete(answer))
        },
      } as ReturnType<Transport>
    }
    transports.set(wrapped, {
      asyncCount: () => asyncBase + asyncHashes.length,
      asyncSince: (index) => asyncHashes.slice(Math.max(0, index - asyncBase)),
      pending,
      taken: () => taken,
    })
    return wrapped
  }

  function wrap<target extends object>(
    target: target,
    options: wrap.Options,
  ): target {
    const { enabled, fix, signal, skip, snapshot, surface } = options
    // The transactions of the transport that the target sends through. Without them, nothing
    // shows that the node took no transaction of a call, so no call retries.
    const sent = options.transport && transports.get(options.transport)
    const cache = new WeakMap<object, unknown>()

    /** Calls `fn` with `args`, and retries after a failure, as {@link attempt} does. */
    function call(
      fn: (...args: readonly unknown[]) => unknown,
      self: unknown,
      args: readonly unknown[],
    ): unknown {
      // The state that the latest send started with, which its fix reads.
      let state: unknown
      // The count of taken transactions that the latest send started with.
      let started = sent?.taken()
      // The count of async transaction hashes that the latest send started with.
      let startedAsync = sent?.asyncCount() ?? 0
      return attempt(
        (account) => {
          state = snapshot()
          started = sent?.taken()
          startedAsync = sent?.asyncCount() ?? 0
          const nextArgs =
            account === undefined
              ? args
              : args.length === 0
                ? [{ account }]
                : args[0] && typeof args[0] === 'object'
                  ? [{ ...(args[0] as object), account }, ...args.slice(1)]
                  : args
          const result: unknown = Reflect.apply(fn, self, nextArgs)
          if (!(result instanceof Promise)) return result
          return result.catch(async (error: unknown) => {
            // An action can send its transactions at once, so a failure of one can arrive before
            // the answer of another. The count holds a transaction only after its answer.
            if (sent && classify(error)) await Promise.allSettled(sent.pending)
            throw error
          })
        },
        {
          // An action can send several transactions, and a retry calls the whole action again. So a
          // failure after the node took a transaction rejects as it is, and no transaction that
          // settled sends twice.
          classify: (error) =>
            sent && sent.taken() === started ? classify(error) : undefined,
          enabled,
          fix: (failure, error) => fix(failure, error, args[0], state),
          // Only the hashes that the call returned are its own: other calls of the client send
          // through the same transport at the same time.
          pending: (result) =>
            sent
              ?.asyncSince(startedAsync)
              .filter((hash) => returned(result, hash)),
          reason: options.reason,
          signal,
          surface,
        },
      )
    }

    function proxy(value: object, root: boolean): object {
      const cached = cache.get(value)
      if (cached) return cached as object
      const wrapped = new Proxy(value, {
        get(object, key, receiver) {
          const member = Reflect.get(object, key, receiver)
          if (typeof key !== 'string') return member
          // A client that `extend` returns holds the same actions, which retry as this client's do.
          if (root && key === 'extend' && typeof member === 'function')
            return (...args: readonly unknown[]) =>
              wrap(Reflect.apply(member, object, args) as object, options)
          if ((root && skip.has(key)) || reads.test(key) || messages.test(key))
            return member
          if (typeof member === 'function')
            // The proxy keeps the action's own members, such as `transfer.estimateGas`, which send
            // nothing and reject as they are.
            return new Proxy(member, {
              apply: (fn, _, args: readonly unknown[]) =>
                follows(args, {
                  account: Reflect.get(target, 'account'),
                  own: options.follows,
                })
                  ? call(fn as never, object, args)
                  : Reflect.apply(fn, object, args),
            })
          // An action group, such as `token`, holds the actions.
          if (member && typeof member === 'object') return proxy(member, false)
          return member
        },
      })
      cache.set(value, wrapped)
      return wrapped
    }

    return proxy(target, true) as target
  }

  return {
    classify,
    errorName: (error) => refusal(error)?.errorName,
    async limit(request, options) {
      const spend = await exhausts(request, options)
      if (!spend) return undefined
      const error = new RpcRequestError({
        body: { method: 'eth_fillTransaction' },
        error: {
          code: 3,
          data: encodeErrorResult({
            abi: Abis.accountKeychain,
            errorName: 'SpendingLimitExceeded',
          }),
          message:
            'execution reverted: Account keychain error: SpendingLimitExceeded(SpendingLimitExceeded)',
        },
        url: '',
      })
      refused.set(error, spend)
      return error
    },
    transport,
    wrap,
  }
}

export declare namespace create {
  type ReturnType = {
    /**
     * Returns the failure of `error`, or `undefined` for an error that no retry handles, or one
     * that the node may have taken a transaction for.
     */
    classify: (error: unknown) => Failure | undefined
    /**
     * Returns the name of the node's error of a refusal that the transport marked, such as
     * `CallNotAllowed`, or `undefined` for an error that carries no mark, since the node may have
     * taken its transaction.
     */
    errorName: (error: unknown) => string | undefined
    /**
     * Resolves a marked refusal if the transfers of a prepared transaction spend the whole limit that
     * also pays its fee. Runs `options.payer` only if several limits can pay the fee.
     */
    limit: (
      request: unknown,
      options: exhausts.Options,
    ) => Promise<RpcRequestError | undefined>
    /**
     * Returns `transport`, whose refusals of a send carry a mark that `classify` reads. A refusal is
     * an error response of the node, with a JSON-RPC `code`. A failure to reach the node carries no
     * mark, since the node may have taken the transaction. The timeout of an
     * `eth_sendRawTransactionSync`, code `4`, carries none either, since the node took it.
     *
     * The transport also counts each transaction that the node takes, or may have taken, and holds
     * each one that waits for its answer. Each returned transport holds its own count. `wrap` reads
     * both, of the transport that its `options.transport` names.
     */
    transport: (transport: Transport) => Transport
    /**
     * Returns `target` with each action, also in its action groups and in the clients that `extend`
     * returns, wrapped so that a rejection with a failure of an enabled kind runs `options.fix`,
     * then calls the action again. Each kind retries once for each call. Actions that send no
     * transaction, calls that name an `account` other than the target's, and the keys of
     * `options.skip` return as they are.
     *
     * A retry calls the whole action again, so it runs only while the node took no transaction
     * since the call started. A failure after that rejects as it is, such as a refusal of the second
     * transaction of an action that sends two. The count is that of `options.transport`, which the
     * target sends through, and it names no call. So a transaction of another call through the same
     * transport that the node takes during the call also ends the call's retry. A transaction
     * through another transport of the retry does not, such as one of another chain's client.
     * Without `options.transport`, no call retries.
     *
     * If a transaction of the transport waits for its answer when the call fails, the call waits
     * for the answer, and then reads the count. So an action that sends two transactions at once
     * retries only if the node refused both. The count misses a transaction that an action sends
     * after it rejects.
     */
    wrap: <target extends object>(
      target: target,
      options: wrap.Options,
    ) => target
  }
}

export declare namespace wrap {
  type Options = {
    /** Returns whether a failure of `kind` retries. */
    enabled: (kind: Kind) => boolean
    /**
     * Returns whether a call that names `account` signs with the client's account, such as an account
     * that the preparation of a transaction bound. Absent, only the client's own account does.
     */
    follows?: ((account: unknown) => boolean) | undefined
    /**
     * Shows the screen that resolves `failure`, and resolves once the transaction can send again,
     * with the end of its hold of the send, as {@link attempt} reads it. Rejects when the user
     * closes it. `parameters` is the call's first argument, such as a transfer's `amount` and
     * `token`, and `state` is what `snapshot` returned when the call started.
     */
    fix: (
      failure: Failure,
      error: unknown,
      parameters: unknown,
      state: unknown,
    ) => Promise<Held | undefined | void>
    /** Returns the rejection when the signal ends the wait for a fix. */
    reason?: typeof Signal.aborted | undefined
    /** Rejects a call that waits for a fix with the signal's reason, before it sends again. */
    signal: AbortSignal | undefined
    /** The members of the target that are its settings, not its actions. */
    skip: ReadonlySet<string>
    /** Returns the state that a call starts with, such as the session that signs it. */
    snapshot: () => unknown
    /**
     * Returns the error that a rejection that no retry handles rejects with, such as the instance's
     * error among the causes of Viem's. Absent, the call rejects with its own error.
     */
    surface?: ((error: unknown) => unknown) | undefined
    /**
     * The transport that the target sends through, as `transport` of the same retry returned it.
     * The calls read its count of taken transactions. Without it, no call retries.
     */
    transport: Transport | undefined
  }
}

/**
 * Calls `send`, and after a rejection with a failure of an enabled kind, runs `options.fix`, then
 * calls `send` again. Each kind retries once, so a second failure of the kind rejects. A result that
 * is no promise returns as it is. The fix can resolve with the end of its hold of the next send,
 * which runs once that send settles, before a fix of its own failure, or at once if it never sends.
 *
 * @example
 * ```ts
 * const response = await Retry.attempt(() => pay(), { classify, enabled, fix, signal })
 * ```
 */
export function attempt<value>(
  send: (account?: unknown) => value,
  options: attempt.Options,
): value {
  const {
    classify,
    enabled,
    fix,
    pending,
    reason = Signal.aborted,
    signal,
    surface,
  } = options

  function endOf(held: Held | undefined | void): Release | undefined {
    return typeof held === 'function' ? held : held?.release
  }

  /**
   * Calls `send`, and retries after a failure of a kind outside `tried`. `release` ends the hold of
   * the fix that let `send` run again, once its send settles.
   */
  function call(tried: ReadonlySet<Kind>, held?: Held | void): unknown {
    const release = endOf(held)
    const account = typeof held === 'function' ? undefined : held?.account
    let result: unknown
    try {
      result = send(account)
    } finally {
      if (!(result instanceof Promise)) release?.()
    }
    if (!(result instanceof Promise)) return result
    return result
      .then(
        (value) => {
          release?.(pending?.(value))
          return value
        },
        (error: unknown) => {
          release?.()
          throw error
        },
      )
      .catch(async (error: unknown) => {
        const failure = classify(error)
        if (!failure || tried.has(failure.kind) || !enabled(failure.kind))
          throw surface ? surface(error) : error
        // A fix that another call started serves this one too, so this call's signal ends its own
        // wait, and stops its own send. A fix that resolves after the abort holds a send that never
        // follows, so its hold ends.
        const fixing = fix(failure, error)
        const nextHeld = await Signal.abortable(fixing, {
          reason,
          signal,
        }).catch((reason: unknown) => {
          void fixing.then(
            (late) => endOf(late)?.(),
            () => undefined,
          )
          throw reason
        })
        if (signal?.aborted) {
          endOf(nextHeld)?.()
          throw reason(signal)
        }
        return call(new Set([...tried, failure.kind]), nextHeld)
      })
  }

  return call(new Set()) as value
}

export declare namespace attempt {
  type Options = {
    /** Returns the failure of an error, or `undefined` for an error that no retry handles. */
    classify: (error: unknown) => Failure | undefined
    /** Returns whether a failure of `kind` retries. */
    enabled: (kind: Kind) => boolean
    /**
     * Shows the screen that resolves `failure`, and resolves once `send` can run again, with the end
     * of its hold of that send. Absent, the fix holds nothing. Rejects when the user closes it.
     */
    fix: (failure: Failure, error: unknown) => Promise<Held | undefined | void>
    /**
     * Returns the unconfirmed async transaction hashes that the latest attempt sent and resolved
     * with, as `result`, if any.
     */
    pending?: ((result: unknown) => readonly Hex[] | undefined) | undefined
    /** Returns the rejection when the signal ends the wait for a fix. */
    reason?: typeof Signal.aborted | undefined
    /** Rejects a call that waits for a fix with the signal's reason, before it sends again. */
    signal: AbortSignal | undefined
    /**
     * Returns the error that a rejection that no retry handles rejects with, such as the instance's
     * error among the causes of Viem's. Absent, the call rejects with its own error.
     */
    surface?: ((error: unknown) => unknown) | undefined
  }
}

/**
 * Returns the error name of the node's bare refusal in `error` or its causes, or `undefined` for
 * another error, such as a refusal with revert data. The node's transaction pool refuses a raw
 * transaction with the bare name of the error and no revert data, such as `SpendingLimitExceeded`
 * for a fee that the limit of the fee token lacks.
 *
 * @example
 * ```ts
 * const name = Retry.bare(error) // 'SpendingLimitExceeded'
 * ```
 */
export function bare(error: unknown): keyof typeof kinds | undefined {
  if (ExecutionError.from(error as Error).errorName in kinds) return undefined
  const seen = new Set<unknown>()
  for (
    let cause: unknown = error;
    cause && typeof cause === 'object' && !seen.has(cause);
    cause = (cause as { cause?: unknown }).cause
  ) {
    seen.add(cause)
    const details = (cause as { details?: unknown }).details
    if (typeof details !== 'string') continue
    const name = details.trim()
    if (Object.hasOwn(kinds, name)) return name as keyof typeof kinds
    // Some nodes print the zero-argument refusal without the repeated name that Viem decodes.
    if (
      /^(?:keychain precompile error: Account keychain error: )?KeyAlreadyRevoked(?:\(\))?$/.test(
        name,
      )
    )
      return 'KeyAlreadyRevoked'
  }
  return undefined
}

/**
 * Returns whether the node refused a transaction for its access key, since the chain holds the
 * access key revoked or expired, or does not hold it. An access key that expired on the chain can
 * still read as live on a device whose clock runs behind. Any error decodes, also one of another
 * copy of Viem.
 *
 * @example
 * ```ts
 * if (Retry.refusesAccessKey(error)) throw new Accounts.AccessKeyRequiredError({ cause: error })
 * ```
 */
export function refusesAccessKey(error: Error): boolean {
  const name = bare(error) ?? ExecutionError.from(error).errorName
  return (
    Object.hasOwn(kinds, name) &&
    kinds[name as keyof typeof kinds] === 'accessKey'
  )
}

/**
 * Returns the amount and token of the call that `error` refused for a spent limit, which Viem's
 * `AccessKeySpendingLimitExceededError` holds in the error or its causes. Returns `null` for that
 * error without both, such as a refusal of the fee payment.
 *
 * Without that error, returns the TIP-20 `transfer` or `transferWithMemo` of `options.parameters`,
 * a transaction request of one call. For a batch whose every call is such a transfer of one token,
 * returns their sum. Returns `undefined` for another request. Viem adds its error only around an
 * action, so a tree-shakable action, such as `transferSync` of `wagmi/tempo`, reaches the
 * client's `sendTransactionSync` with its call's `to` and `data`, and a refusal without that error.
 *
 * @example
 * ```ts
 * const named = Retry.refused(error, { parameters }) // { amount: 101000000n, token: '0x20c0…' }
 * ```
 */
export function refused(
  error: unknown,
  options: refused.Options = {},
): Spend | null | undefined {
  const seen = new Set<unknown>()
  let current = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const entry = current as {
      amount?: unknown
      cause?: unknown
      fee?: unknown
      name?: unknown
      token?: unknown
    }
    // Several copies of Viem can load, so the error's name identifies it.
    if (entry.name === 'AccessKeySpendingLimitExceededError')
      return entry.fee !== true &&
        typeof entry.amount === 'bigint' &&
        typeof entry.token === 'string' &&
        Address.validate(entry.token, { strict: false })
        ? { amount: entry.amount, token: entry.token }
        : null
    current = entry.cause
  }
  return transferred(options.parameters)
}

export declare namespace refused {
  type Options = {
    /**
     * The first argument of the refused call, such as the `to` and `data` of a transaction
     * request, or its `calls`. Absent, only Viem's error names the spend.
     */
    parameters?: unknown
  }
}

/**
 * Returns the spend of a token that exhausts a new limit before its fee: the sum of the transaction's
 * transfers of the token. Viem resolves the fee token, fee cap and sponsorship before this check.
 */
async function exhausts(
  request: unknown,
  options: exhausts.Options,
): Promise<Spend | undefined> {
  if (!request || typeof request !== 'object') return undefined
  const {
    account,
    feePayer,
    feePayerSignature,
    gas,
    keyAuthorization,
    maxFeePerGas,
  } = request as {
    account?: { accessKeyAddress?: Hex; source?: string } | null | undefined
    feePayer?: unknown
    feePayerSignature?: unknown
    gas?: bigint
    keyAuthorization?:
      | {
          address: Hex
          limits?: readonly { limit: bigint; token: Hex }[] | null | undefined
        }
      | null
      | undefined
    maxFeePerGas?: bigint
  }
  const limits = keyAuthorization?.limits
  if (!limits || feePayer || feePayerSignature || !gas || !maxFeePerGas)
    return undefined
  // A transaction can register an access key that does not sign it, whose limits then hold no spend.
  if (
    account?.source !== 'accessKey' ||
    !account.accessKeyAddress ||
    !Address.isEqual(account.accessKeyAddress, keyAuthorization.address)
  )
    return undefined

  const { calls = [request] } = request as { calls?: readonly Call[] }
  const spends = calls.map((call) => transferred_call(call))
  const sums = new Map<string, Spend>()
  for (const spend of spends) {
    if (!spend) continue
    const key = spend.token.toLowerCase()
    const amount = (sums.get(key)?.amount ?? 0n) + spend.amount
    sums.set(key, { amount, token: spend.token })
  }
  const exhausted = [...sums.values()].filter((spend) =>
    limits.some(
      (entry) =>
        Address.isEqual(entry.token, spend.token) &&
        spend.amount >= entry.limit,
    ),
  )
  const [first] = exhausted
  if (!first) return undefined

  const named = feeToken(request)
  if (!named && limits.length === 1) return first
  const payer =
    named ??
    (await options.payer(
      spends.every((spend) => spend !== undefined)
        ? [...sums.values()].map((spend) => spend.token)
        : [],
    ))
  return payer && exhausted.find((spend) => Address.isEqual(spend.token, payer))
}

declare namespace exhausts {
  type Options = {
    /**
     * Reads the token that pays the fee of a transaction that names none. `tokens` are those that the
     * transaction transfers, empty if it has another call. Resolves `undefined` if unknown.
     */
    payer: (tokens: readonly Hex[]) => Promise<Hex | undefined>
  }
}

/**
 * Returns the token and the amount that a transaction request sends with TIP-20 `transfer` and
 * `transferWithMemo` calls: the one of its one call, or the sum of a batch whose every call is one
 * of the same token. Returns `undefined` for another request, such as a batch with another call,
 * whose spend no sum names.
 */
function transferred(parameters: unknown): Spend | undefined {
  if (!parameters || typeof parameters !== 'object') return undefined
  const { calls = [parameters] } = parameters as { calls?: unknown }
  if (!Array.isArray(calls)) return undefined
  let total: Spend | undefined
  for (const call of calls as readonly (Call | undefined)[]) {
    const spend = transferred_call(call)
    if (!spend) return undefined
    if (total && !Address.isEqual(spend.token, total.token)) return undefined
    total = { amount: (total?.amount ?? 0n) + spend.amount, token: spend.token }
  }
  return total
}

/**
 * Returns the amount and token of the TIP-20 `transfer` or `transferWithMemo` of `call`, encoded or
 * in its ABI form, or `undefined` for another call. A transfer from another account, such as
 * `transferFrom`, spends none of the access key's limit, so it returns `undefined`.
 */
function transferred_call(call: Call | undefined): Spend | undefined {
  // A call in its ABI form, such as one of wagmi's `writeContractSync`, names `address` and
  // `args` in place of `to` and `data`.
  const { address, args, data, functionName, to = address } = call ?? {}
  if (typeof to !== 'string') return undefined
  if (!Address.validate(to, { strict: false })) return undefined
  if (!to.toLowerCase().startsWith(tip20Prefix)) return undefined

  const decoded = (() => {
    if (typeof data !== 'string') return { args, functionName }
    try {
      return decodeFunctionData({ abi: Abis.tip20, data: data as Hex })
    } catch {
      return undefined
    }
  })()
  if (
    decoded?.functionName !== 'transfer' &&
    decoded?.functionName !== 'transferWithMemo'
  )
    return undefined
  const amount = Array.isArray(decoded.args) ? decoded.args[1] : undefined
  if (typeof amount !== 'bigint') return undefined
  return { amount, token: to }
}

/** A call of a transaction request, as Viem's actions pass it. */
type Call = {
  /** The called contract of a call in its ABI form. */
  address?: unknown
  /** The arguments of a call in its ABI form. */
  args?: unknown
  /** The call's data. */
  data?: unknown
  /** The function of a call in its ABI form. */
  functionName?: unknown
  /** The called contract. */
  to?: unknown
}

/**
 * Returns whether the limit of `token` pays the network fee of a call besides its spend: whether
 * `options.feeToken` is `token`, or, without a fee token, what `options.pays` reads, such as
 * whether `token` is a `USD` stablecoin. A call with a fee token reads nothing.
 *
 * @example
 * ```ts
 * const charged = await Retry.charges(token, {
 *   feeToken: undefined,
 *   pays: () => Promise.resolve(true),
 * }) // true
 * ```
 */
export async function charges(
  token: Address.Address,
  options: charges.Options,
): Promise<boolean> {
  const { feeToken, pays } = options
  if (feeToken) return Address.isEqual(feeToken, token)
  return await pays()
}

export declare namespace charges {
  type Options = {
    /** The token that pays the call's fees, such as its `feeToken`. Absent without one. */
    feeToken: Address.Address | undefined
    /** Reads whether `token` pays network fees, for a call without a fee token. */
    pays: () => Promise<boolean>
  }
}

/**
 * Returns the limits of `authorization` whose spending counts toward the refusal of
 * `options.refused`. Each transaction spends part of a limit that pays only network fees, so such a
 * limit counts for no refusal that names a spend. It counts for a refusal of the fee payment, and
 * for a refusal without Viem's error, which can be one of the fee payment.
 *
 * @example
 * ```ts
 * const limits = Retry.counted(session.accessKey.keyAuthorization, {
 *   refused: Retry.refused(error),
 * })
 * ```
 */
export function counted(
  authorization: counted.Authorization,
  options: counted.Options,
): counted.ReturnType {
  const { limits = [] } = authorization
  if (!options.refused) return limits

  const fees = FeeAllowance.of(authorization)
  return limits.filter((entry) => !fees.includes(entry))
}

export declare namespace counted {
  type Authorization = Parameters<typeof FeeAllowance.of>[0]

  type Options = {
    /** The spend that the refusal names, as {@link refused} returns it. */
    refused: object | null | undefined
  }

  type ReturnType = globalThis.ReturnType<typeof FeeAllowance.of>
}

/**
 * Returns whether the call of `options.parameters` sends at most the whole limit of its token in
 * `limits`, with `options.fees` on top, which a new access key with the same limits can send.
 * Returns `undefined` for a call without a `bigint` `amount` and the ID or address of a limited token.
 *
 * @example
 * ```ts
 * const sends = Retry.within(limits, { parameters: { amount: 1n, token } }) // true
 * ```
 */
export function within(
  limits:
    | readonly { limit: bigint | `0x${string}`; token: `0x${string}` }[]
    | undefined,
  options: within.Options,
) {
  const { fees = 0n, parameters } = options
  if (!parameters || typeof parameters !== 'object') return undefined
  const { amount, token } = parameters as { amount?: unknown; token?: unknown }
  if (typeof amount !== 'bigint') return undefined
  const address = (() => {
    if (typeof token === 'string' && Address.validate(token, { strict: false }))
      return token
    if (typeof token !== 'bigint') return undefined
    try {
      return TokenId.toAddress(token)
    } catch {
      // An action can name a value outside the range of token IDs.
      return undefined
    }
  })()
  if (!address) return undefined
  const entry = limits?.find((limit) => Address.isEqual(limit.token, address))
  if (!entry) return undefined
  return amount + fees <= BigInt(entry.limit)
}

export declare namespace within {
  type Options = {
    /**
     * The amount that the limit also pays besides the call, such as network fees, in the token's
     * base units. Defaults to `0n`.
     */
    fees?: bigint | undefined
    /** The call's first argument, or the amount and token that {@link refused} returns. */
    parameters: unknown
  }
}

/**
 * Returns the amount that a new access key's limit adds to the old limit of the token of `spend`,
 * which a spending limit refused. A new access key holds no spend, so only the whole limit decides.
 * A spend above the whole limit leaves the old limit for the fee, so with `band` the raise adds the part
 * of the fee allowance that the old limit lacks.
 *
 * | `within`    | `band`  | Returns                            |
 * | ----------- | ------- | ---------------------------------- |
 * | `false`     | `false` | `spend`                            |
 * | `false`     | `true`  | `spend` and the allowance beyond `limits` |
 * | `true`      | `true`  | {@link fees} of the token of `spend` |
 * | `true`      | `false` | `undefined`                        |
 * | `undefined` | any     | `undefined`                        |
 *
 * @example
 * ```ts
 * const raise = Retry.raise({ amount: 2_000_000n, token }, { band: false, within: false })
 * // { amount: 2000000n, token }
 * ```
 */
export function raise(spend: Spend, options: raise.Options): Spend | undefined {
  const { band, limits, within } = options
  if (within === false) {
    const entry = limits?.find((limit) =>
      Address.isEqual(limit.token, spend.token),
    )
    const rest = entry && band ? fees - BigInt(entry.limit) : 0n
    return rest > 0n
      ? { amount: spend.amount + rest, token: spend.token }
      : spend
  }
  if (within === true && band) return { amount: fees, token: spend.token }
  return undefined
}

export declare namespace raise {
  type Options = {
    /**
     * Whether the fee allowance takes the spend above the whole limit, whose token pays the fee. A
     * sponsor or another token can pay the fee instead.
     */
    band: boolean
    /** The whole limits of the access key that the spending limit refused. */
    limits?:
      | readonly { limit: bigint | `0x${string}`; token: `0x${string}` }[]
      | undefined
    /** Whether the whole limit holds the spend, as {@link within} returns it. */
    within: boolean | undefined
  }
}

/**
 * Returns the address of the fee token that the transaction request of `parameters` picks:
 * `parameters.feeToken`, else `parameters.chain?.feeToken` when `parameters.chain` is passed
 * (which overrides the client's chain in Viem), else `options.fallback`. Returns `undefined` when
 * the resolved value names no token.
 *
 * @example
 * ```ts
 * const token = Retry.feeToken(parameters, { fallback })
 * ```
 */
export function feeToken(
  parameters: unknown,
  options: feeToken.Options = {},
): `0x${string}` | undefined {
  const request =
    parameters && typeof parameters === 'object'
      ? (parameters as {
          chain?: { feeToken?: unknown } | null | undefined
          feeToken?: unknown
        })
      : undefined
  const chainToken =
    request?.chain !== undefined ? request.chain?.feeToken : options.fallback
  // Viem's chain hook (`if (!request.feeToken && request.chain?.feeToken)`) replaces a falsy
  // `feeToken` such as `0n` with a truthy chain fee token before filling or signing.
  const token = request?.feeToken || chainToken || request?.feeToken
  if (typeof token === 'bigint') return TokenId.toAddress(token)
  if (typeof token === 'string' && Address.validate(token)) return token
  return undefined
}

export declare namespace feeToken {
  type Options = {
    /** The fee token of the client, plugin options, or default chain. */
    fallback?: unknown
  }
}

/**
 * Returns `limits` with the limit of `options.token` that the access key has left. The chain's
 * remaining limit counts the spend of earlier sends, the reset of a periodic limit, and an update
 * of the limit. Without `options.remaining`, such as for an access key that the chain does not
 * hold yet, returns `limits` as they are.
 *
 * @example
 * ```ts
 * const limits = Retry.rest([{ limit: 3_000_000n, token }], { remaining: 1_000_000n, token })
 * // [{ limit: 1000000n, token }]
 * ```
 */
export function rest<const limit extends rest.Limit>(
  limits: readonly limit[] | undefined,
  options: rest.Options,
): readonly (limit | rest.Limit)[] | undefined {
  const { remaining, token } = options
  if (remaining === undefined) return limits
  return limits?.map((entry) =>
    Address.isEqual(entry.token, token)
      ? { ...entry, limit: remaining }
      : entry,
  )
}

export declare namespace rest {
  type Limit = { limit: bigint | `0x${string}`; token: `0x${string}` }

  type Options = {
    /**
     * The limit of `token` that the chain holds for the access key, in base units. Absent for an
     * access key that the chain does not hold.
     */
    remaining: bigint | undefined
    /** The token's address. */
    token: Address.Address
  }
}

/**
 * Returns whether a relay or another fee payer sponsors the transaction of `parameters`, so the
 * sender's access key limit pays no network fee. A `feePayer` equal to `options.account` is the
 * sender itself and is not externally sponsored.
 *
 * @example
 * ```ts
 * const free = Retry.sponsored(parameters, {
 *   account: '0x0000000000000000000000000000000000000001',
 *   relayed: false,
 * })
 * ```
 */
export function sponsored(
  parameters: unknown,
  options: sponsored.Options,
): boolean {
  if (options.relayed) return true
  if (!parameters || typeof parameters !== 'object') return false
  const { feePayer, feePayerSignature } = parameters as {
    feePayer?: unknown
    feePayerSignature?: unknown
  }
  if (feePayer === true || feePayerSignature !== undefined) return true
  const address =
    typeof feePayer === 'string'
      ? feePayer
      : feePayer && typeof feePayer === 'object' && 'address' in feePayer
        ? feePayer.address
        : undefined
  return (
    typeof address === 'string' &&
    Address.validate(address) &&
    !Address.isEqual(address, options.account)
  )
}

export declare namespace sponsored {
  type Options = {
    /** The sender account's address. */
    account: `0x${string}`
    /** Whether the plugin's relay route sponsors the call's transactions. */
    relayed: boolean
  }
}

/**
 * Returns whether the headless renewal of an expired access key keeps that access key's holder: the
 * same user, the same organization or none on both, and an access key on the same account. The retry
 * commits only a renewal that keeps it, so a renewal for another context never signs the resend.
 *
 * @example
 * ```ts
 * const kept = Retry.keeps({
 *   expired: { account: '0x…', organization: 'org_…', user: 'user_1' },
 *   renewed: { account: '0x…', organization: 'org_…', user: 'user_1' },
 * })
 * // true
 * ```
 */
export function keeps(options: keeps.Options): boolean {
  const { expired, renewed } = options
  if (!renewed?.account || !expired.account || !expired.user) return false
  return (
    renewed.user === expired.user &&
    renewed.organization === expired.organization &&
    Address.isEqual(renewed.account, expired.account)
  )
}

export declare namespace keeps {
  type Options = {
    /** The holder of the expired access key: its account on chain, and the session's user and organization. */
    expired: Holder
    /** The holder of the renewal's access key. Absent for a renewal that returned nothing. */
    renewed: Holder | undefined
  }

  /** The user, organization, and account that an access key belongs to. */
  type Holder = {
    /** The account of the access key. Absent for a session without one. */
    account: Address.Address | undefined
    /** The organization ID. Absent for a session of no organization. */
    organization: string | undefined
    /** The user's ID. Absent for a session without one. */
    user: string | undefined
  }
}

/**
 * Returns whether a retry accepts the replacement session of a sign-in or a device grant: the same
 * user, the same organization or none on both, an access key, and the expected account if the retry
 * names one. The retry discards any other replacement and rejects with `RetryAccountError`.
 *
 * @example
 * ```ts
 * const accepted = Retry.accepts({
 *   expected: '0x…',
 *   original: { organization: 'org_…', user: 'user_1' },
 *   replacement: { account: '0x…', organization: 'org_…', user: 'user_1' },
 * })
 * // true
 * ```
 */
export function accepts(options: accepts.Options): boolean {
  const { expected, original, replacement } = options
  if (!replacement.account) return false
  return (
    replacement.user === original.user &&
    replacement.organization === original.organization &&
    (expected === undefined || Address.isEqual(replacement.account, expected))
  )
}

export declare namespace accepts {
  type Options = {
    /** The account that the replacement's access key must hold. Absent, any account. */
    expected: Address.Address | undefined
    /** The user and organization of the session that the retry replaces. */
    original: Omit<keeps.Holder, 'account'>
    /** The holder of the replacement's access key. */
    replacement: keeps.Holder
  }
}

/**
 * Returns whether the refusal of a retry's sign-in on a page is the user's denial, which closes the
 * retry with `RetryClosedError`. A callback names a refusal of Tempo ID for the sign-in's
 * organization only in its description, which another release of Tempo ID can word otherwise. So a
 * retry that names an organization keeps each refusal. A refusal with `signedIn` ends the session,
 * so it keeps its error.
 *
 * @example
 * ```ts
 * const closes = Retry.denied(error, { organization: undefined })
 * // true for the user's denial
 * ```
 */
export function denied(error: unknown, options: denied.Options): boolean {
  if (options.organization !== undefined) return false
  return (
    error instanceof RequestError &&
    error.code === 'access_denied' &&
    error.reason === undefined &&
    !error.signedIn
  )
}

export declare namespace denied {
  type Options = {
    /** The organization ID that the retry's sign-in names. Absent for a session of no organization. */
    organization: string | undefined
  }
}

/**
 * Returns whether a retry requests the renewal of an expired access key with no screen, before a
 * sign-in on Tempo ID's page. Tempo ID refuses the request for an account that only passkeys own. For
 * a session without the access key's account, such as after a dialog's sign-in, the signature of the
 * expired access key's authorization names the owners that signed it.
 *
 * @example
 * ```ts
 * const requests = Retry.headless({
 *   accessKey: { account: '0x…', chainId: 4217 },
 *   session: {
 *     accessKey: { account: '0x…', chainId: 4217 },
 *     account: { address: '0x…', owner: 'webAuthn' },
 *   },
 * })
 * // false
 * ```
 */
export function headless(options: headless.Options): boolean {
  const { accessKey, session } = options
  const { account } = session
  // The session's account is the one on the chain of its own access key, also while a switch moves
  // the session to another chain. Its owners can differ on another chain, and so can its address, so
  // it tells nothing of another account. The signers of the expired access key then stand in for the
  // owners.
  if (
    !account ||
    !session.accessKey ||
    session.accessKey.chainId !== accessKey.chainId ||
    !Address.isEqual(account.address, accessKey.account)
  )
    return (
      !accessKey.keyAuthorization || !passkeySigned(accessKey.keyAuthorization)
    )
  return account.owner !== 'webAuthn'
}

export declare namespace headless {
  type Options = {
    /** The expired access key, with the signature of its authorization. */
    accessKey: AccessKey & {
      keyAuthorization?: Signed | undefined
    }
    /** The session that holds it, with its own access key and the account on that access key's chain. */
    session: {
      accessKey?: AccessKey | undefined
      account?: Pick<TempoAccount, 'address' | 'owner'> | undefined
    }
  }

  type AccessKey = Pick<
    NonNullable<Session.Any['accessKey']>,
    'account' | 'chainId'
  >

  /** The signature of a key authorization, in the node's RPC format. */
  type Signed = { signature: SignatureEnvelope.SignatureEnvelopeRpc }
}

/**
 * Returns whether every owner signed with a passkey. A quorum alone reveals nothing about the other owners.
 */
function passkeySigned(authorization: headless.Signed) {
  const signature = SignatureEnvelope.fromRpc(authorization.signature)
  if (signature.type !== 'configurable') return signature.type === 'webAuthn'
  return (
    signature.signatures.length === signature.config.owners.length &&
    signature.signatures.every((entry) => entry.type === 'webAuthn')
  )
}

/**
 * Returns what a retry does with the headless renewal of an expired access key, and whether the retry
 * revokes the renewal's refresh token. A sign-in or a sign-out that replaced the chain's access key
 * during the renewal supersedes it, and the renewal's own change ends its tokens. Another retry's
 * commit on another chain keeps the chain's access key, so it supersedes nothing. A renewal that the
 * retry neither keeps nor supersedes sets no session, so its refresh token ends.
 *
 * | `overtaken` and `replaced` | `kept`  | `aborted` | `action`    |
 * | ------------------------ | ------- | --------- | ----------- |
 * | `true`                   | any     | any       | `supersede` |
 * | `false`                  | `false` | any       | `fallback`  |
 * | `false`                  | `true`  | `true`    | `abort`     |
 * | `false`                  | `true`  | `false`   | `commit`    |
 *
 * @example
 * ```ts
 * const { action, revoke } = Retry.renewal({
 *   aborted: false,
 *   issued: true,
 *   kept: true,
 *   overtaken: false,
 *   replaced: false,
 * })
 * // { action: 'commit', revoke: false }
 * ```
 */
export function renewal(options: renewal.Options): renewal.ReturnType {
  const { aborted, issued, kept, overtaken, replaced } = options
  const action = (() => {
    if (overtaken && replaced) return 'supersede'
    if (!kept) return 'fallback'
    if (aborted) return 'abort'
    return 'commit'
  })()
  return {
    action,
    revoke: issued && (action === 'abort' || action === 'fallback'),
  }
}

export declare namespace renewal {
  type Options = {
    /** Whether the retry's `signal` aborted. */
    aborted: boolean
    /** Whether the renewal returned a refresh token. */
    issued: boolean
    /** Whether the renewal returned an access key for the session's user and account. */
    kept: boolean
    /** Whether a sign-in, a sign-out, or another retry's commit completed during the renewal. */
    overtaken: boolean
    /** Whether the session no longer holds the expired access key on the retry's chain. */
    replaced: boolean
  }

  type ReturnType = {
    /**
     * `commit` sets the renewal as the session, `abort` rejects with the signal's reason,
     * `supersede` ends the renewal through its change and rejects with `Accounts.SupersededError`,
     * and `fallback` shows the sign-in.
     */
    action: 'abort' | 'commit' | 'fallback' | 'supersede'
    /** Whether the retry revokes the renewal's refresh token itself. */
    revoke: boolean
  }
}

/**
 * Creates the record of the sends that a retry lets each access key send again, by the access key's
 * address: each holds from the check that lets it send until the send settles. The checks of one
 * access key run one at a time, so a check reads the chain after the sends of the checks before it.
 *
 * @example
 * ```ts
 * const resends = Retry.resends()
 * const release = await resends.check(keyId, async () => {
 *   await resends.settled(keyId, { timeout: 30_000 })
 *   return resends.hold(keyId)
 * })
 * ```
 */
/** How long an unconfirmed async spend stays tracked before expiring, in milliseconds. */
const pendingLimit = 5 * 60_000

/** Per-access-key resend coordinator machine: manages holds, queued checks, and pending async spends. */
const resendMachine = setup({
  actions: {
    cancelCheck: assign(({ context, event }) => {
      if (event.type !== 'check.cancel') return {}
      return { queue: context.queue.filter((entry) => entry !== event.id) }
    }),
    clearPending: assign(({ context, event }) => {
      if (event.type !== 'pending.clear') return {}
      const cleared = new Set(event.hashes.map((hash) => hash.toLowerCase()))
      return {
        pending: context.pending.filter(
          (entry) => !cleared.has(entry.hash.toLowerCase()),
        ),
      }
    }),
    endHold: assign(({ context, event }) => {
      if (event.type !== 'hold.end') return {}
      const held = context.holds.find((entry) => entry.id === event.id)
      if (!held) return {}
      const holds = context.holds.filter((entry) => entry.id !== event.id)
      if (!event.hashes?.length) return { holds }
      const live = context.pending.filter(
        (entry) => event.at - entry.at < pendingLimit,
      )
      const seen = new Set(live.map((entry) => entry.hash.toLowerCase()))
      const added: PendingSpend[] = []
      for (const hash of event.hashes) {
        if (seen.has(hash.toLowerCase())) continue
        seen.add(hash.toLowerCase())
        added.push({
          ...(held.spend
            ? { amount: held.spend.amount, token: held.spend.token }
            : {}),
          at: event.at,
          hash,
        })
      }
      return {
        holds,
        pending: [...live, ...added].slice(-32),
      }
    }),
    enqueueCheck: assign(({ context, event }) => {
      if (event.type !== 'check.enqueue') return {}
      if (context.active === undefined) return { active: event.id }
      return { queue: [...context.queue, event.id] }
    }),
    finishCheck: assign(({ context, event }) => {
      if (event.type !== 'check.finish' || context.active !== event.id)
        return {}
      const [next, ...rest] = context.queue
      return { active: next, queue: rest }
    }),
    startHold: assign(({ context, event }) => {
      if (event.type !== 'hold.start') return {}
      return {
        holds: [...context.holds, { id: event.id, spend: event.spend }],
      }
    }),
  },
  guards: {
    becomesIdleAfterCancel: ({ context, event }) =>
      event.type === 'check.cancel' &&
      context.holds.length === 0 &&
      context.active === undefined &&
      context.queue.every((entry) => entry === event.id),
    becomesIdleAfterFinish: ({ context, event }) =>
      event.type === 'check.finish' &&
      context.active === event.id &&
      context.holds.length === 0 &&
      context.queue.length === 0,
    becomesIdleAfterHoldEnd: ({ context, event }) =>
      event.type === 'hold.end' &&
      context.active === undefined &&
      context.queue.length === 0 &&
      context.holds.every((entry) => entry.id === event.id),
  },
  types: {
    context: {} as {
      active: string | undefined
      holds: readonly { id: string; spend?: Spend | undefined }[]
      pending: readonly PendingSpend[]
      queue: readonly string[]
    },
    events: {} as
      | { id: string; type: 'check.cancel' }
      | { id: string; type: 'check.enqueue' }
      | { id: string; type: 'check.finish' }
      | {
          at: number
          hashes?: readonly Hex[] | undefined
          id: string
          type: 'hold.end'
        }
      | { id: string; spend?: Spend | undefined; type: 'hold.start' }
      | { hashes: readonly Hex[]; type: 'pending.clear' },
  },
}).createMachine({
  context: { active: undefined, holds: [], pending: [], queue: [] },
  id: 'resends',
  initial: 'idle',
  states: {
    active: {
      on: {
        'check.cancel': [
          {
            actions: 'cancelCheck',
            guard: 'becomesIdleAfterCancel',
            target: 'idle',
          },
          { actions: 'cancelCheck' },
        ],
        'check.enqueue': { actions: 'enqueueCheck' },
        'check.finish': [
          {
            actions: 'finishCheck',
            guard: 'becomesIdleAfterFinish',
            target: 'idle',
          },
          { actions: 'finishCheck' },
        ],
        'hold.end': [
          {
            actions: 'endHold',
            guard: 'becomesIdleAfterHoldEnd',
            target: 'idle',
          },
          { actions: 'endHold' },
        ],
        'hold.start': { actions: 'startHold' },
        'pending.clear': { actions: 'clearPending' },
      },
    },
    idle: {
      on: {
        'check.enqueue': { actions: 'enqueueCheck', target: 'active' },
        'hold.start': { actions: 'startHold', target: 'active' },
        'pending.clear': { actions: 'clearPending' },
      },
    },
  },
})

type ResendActor = ActorRefFrom<typeof resendMachine>

export function resends(): resends.ReturnType {
  const actors = new Map<string, ResendActor>()
  // Ids of checks and holds. React Native's shim provides `getRandomValues` only, not `randomUUID`.
  let ids = 0

  function actorOf(key: string): ResendActor {
    let actor = actors.get(key)
    if (!actor) {
      actor = createActor(resendMachine).start()
      actors.set(key, actor)
    }
    return actor
  }

  function cleanup(key: string, actor: ResendActor) {
    const snapshot = actor.getSnapshot()
    if (snapshot.matches('idle') && snapshot.context.pending.length === 0) {
      actor.stop()
      if (actors.get(key) === actor) actors.delete(key)
    }
  }

  async function check<value>(
    accessKey: string,
    fn: (signal: AbortSignal) => Promise<value>,
    options: resends.CheckOptions = {},
  ): Promise<value> {
    const { signal, timeout } = options
    if (signal?.aborted) throw Signal.aborted(signal)
    const key = accessKey.toLowerCase()
    const actor = actorOf(key)
    const id = String(++ids)
    actor.send({ id, type: 'check.enqueue' })
    if (actor.getSnapshot().context.active !== id) {
      try {
        await waitFor(
          actor,
          (snapshot) => snapshot.context.active === id,
          signal ? { signal } : undefined,
        )
      } catch {
        actor.send({ id, type: 'check.cancel' })
        cleanup(key, actor)
        if (signal?.aborted) throw Signal.aborted(signal)
        throw new Error('The check wait ended.')
      }
    }
    const controller = new AbortController()
    const onAbort = () => controller.abort(Signal.aborted(signal!))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer =
      timeout !== undefined
        ? setTimeout(
            () => controller.abort(new Error('The check timed out.')),
            timeout,
          )
        : undefined
    if (signal?.aborted) onAbort()
    try {
      const running = fn(controller.signal)
      // Prevent an unhandled rejection if abort or timeout settles the race before `running` rejects.
      void running.catch(() => undefined)
      return await Signal.abortable(running, {
        signal: controller.signal,
      })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      actor.send({ id, type: 'check.finish' })
      cleanup(key, actor)
    }
  }

  function confirm(accessKey: string, hashes: readonly Hex[]) {
    if (!hashes.length) return
    const key = accessKey.toLowerCase()
    const actor = actors.get(key)
    if (!actor) return
    actor.send({ hashes, type: 'pending.clear' })
    cleanup(key, actor)
  }

  function hold(accessKey: string, options?: resends.HoldOptions): Release {
    const key = accessKey.toLowerCase()
    const actor = actorOf(key)
    const id = String(++ids)
    actor.send({ id, spend: options?.spend, type: 'hold.start' })
    return (hashes) => {
      actor.send({ at: Date.now(), hashes, id, type: 'hold.end' })
      cleanup(key, actor)
    }
  }

  function pending(accessKey: string): readonly PendingSpend[] {
    const key = accessKey.toLowerCase()
    const actor = actors.get(key)
    if (!actor) return []
    const now = Date.now()
    return actor
      .getSnapshot()
      .context.pending.filter((entry) => now - entry.at < pendingLimit)
  }

  async function settled(
    accessKey: string,
    options: { signal?: AbortSignal | undefined; timeout: number },
  ) {
    const { signal, timeout } = options
    const key = accessKey.toLowerCase()
    const actor = actors.get(key)
    if (!actor || actor.getSnapshot().context.holds.length === 0) return true
    if (signal?.aborted) return false
    return await waitFor(
      actor,
      (snapshot) => snapshot.context.holds.length === 0,
      signal ? { signal, timeout } : { timeout },
    ).then(
      () => true,
      () => false,
    )
  }

  return { check, confirm, hold, pending, settled }
}

export declare namespace resends {
  type CheckOptions = {
    /** Aborts waiting for the queue or running the check. */
    signal?: AbortSignal | undefined
    /** Bounds how long the check runs once active, in milliseconds. */
    timeout?: number | undefined
  }

  type HoldOptions = {
    /** The spend of the held send, when known. */
    spend?: Spend | undefined
  }

  type ReturnType = {
    /**
     * Runs `fn` once each earlier check of `accessKey` settled, and returns its result. A hold that
     * `fn` takes counts for each later check. Aborting `options.signal` leaves the queue at once.
     */
    check: <value>(
      accessKey: string,
      fn: (signal: AbortSignal) => Promise<value>,
      options?: CheckOptions,
    ) => Promise<value>
    /** Removes confirmed transaction hashes from the access key's pending async spends. */
    confirm: (accessKey: string, hashes: readonly Hex[]) => void
    /** Holds a send of `accessKey` until the returned function ends the hold. */
    hold: (accessKey: string, options?: HoldOptions) => Release
    /** Returns unconfirmed async sends recorded on `accessKey`. */
    pending: (accessKey: string) => readonly PendingSpend[]
    /**
     * Resolves with `true` once no send of `accessKey` holds it, also one that a hold during the
     * wait added. Resolves with `false` once `options.timeout` passes, in milliseconds, or once
     * `options.signal` aborts.
     */
    settled: (
      accessKey: string,
      options: { signal?: AbortSignal | undefined; timeout: number },
    ) => Promise<boolean>
  }
}

/**
 * Returns whether `error`, or an error in its causes, is the timeout of an
 * `eth_sendRawTransactionSync`, which is code `4` of EIP-7966. The node took the transaction, and
 * ended its wait for the receipt, so the error is no refusal.
 */
function timeout(error: unknown) {
  const seen = new Set<unknown>()
  let current = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const entry = current as { cause?: unknown; code?: unknown }
    if (entry.code === 4) return true
    current = entry.cause
  }
  return false
}

/**
 * Returns whether `error`, or an error in its causes, is the account's refusal to sign a transaction
 * without an access key on the client's chain. Several copies of the package can load, so the
 * error's name identifies it.
 */
function unsigned(error: unknown) {
  return named(error, { name: 'Accounts.AccessKeyRequiredError' })
}

/**
 * Returns whether `error`, or an error in its causes, has `options.name`. The module loads no
 * error class of the plugin, so the name identifies it.
 */
function named(error: unknown, options: { name: string }) {
  const seen = new Set<unknown>()
  let current = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const entry = current as { cause?: unknown; name?: unknown }
    if (entry.name === options.name) return true
    current = entry.cause
  }
  return false
}

/**
 * Returns whether a call with `args` signs with the client's account, which the session's access key
 * follows. A call that names the client's own account, as Viem's contract actions and wagmi's
 * actions do, follows it too. A call that names another `account`, such as the account's root key,
 * does not, nor does an approval by `hash` of a stored operation, which names its own account.
 */
function follows(args: readonly unknown[], options: follows.Options) {
  const [parameters] = args
  if (!parameters || typeof parameters !== 'object') return true
  const { account, hash } = parameters as { account?: unknown; hash?: unknown }
  if (hash !== undefined) return false
  return (
    account === undefined ||
    account === options.account ||
    !!options.own?.(account)
  )
}

declare namespace follows {
  type Options = {
    /** The client's own account, which follows the session. */
    account: unknown
    /** Returns whether `account` stands for the client's own account. */
    own?: ((account: unknown) => boolean) | undefined
  }
}

/**
 * Returns whether a call resolved with `hash`: as its result, or as a value of its result, such as
 * the `hash` of a token action's result.
 */
function returned(result: unknown, hash: Hex): boolean {
  const matches = (value: unknown) =>
    typeof value === 'string' && value.toLowerCase() === hash.toLowerCase()
  if (matches(result)) return true
  if (!result || typeof result !== 'object') return false
  return Object.values(result).some(matches)
}
