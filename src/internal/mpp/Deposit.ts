/**
 * The deposit of an MPP session's channel, which a transaction sends to the TIP-1034 channel
 * reserve, or to the escrow of the session, as the channel opens or tops up. The node's refusal for a spent limit names no amount, so the
 * deposit comes from the refused transaction.
 * @module
 */
import type { Address, Hex } from 'ox'
import { decodeFunctionData, type Transport } from 'viem'
import { Abis } from 'viem/tempo'

/** The deposit of a channel. */
export type Deposit = {
  /** The amount, in the token's base units. */
  amount: bigint
  /** The token's address. */
  token: Address.Address
}

/** The methods that prepare a transaction. Viem estimates one that the node cannot fill. */
const prepares = new Set(['eth_estimateGas', 'eth_fillTransaction'])

/**
 * Creates the record of the deposits whose transaction the node refused to fill or to estimate.
 *
 * @example
 * ```ts
 * const deposits = Deposit.create()
 * const client = createClient({ transport: deposits.transport(http()) })
 *
 * const deposit = deposits.of(error) // { amount: 50000n, token: '0x20c0…' }
 * ```
 */
export function create(): create.ReturnType {
  // The deposit of each refused fill or estimate, by the error of its request.
  const refused = new WeakMap<Error, Deposit>()

  return {
    of(error) {
      const seen = new Set<unknown>()
      let current = error
      while (current instanceof Error && !seen.has(current)) {
        const deposit = refused.get(current)
        if (deposit) return deposit
        seen.add(current)
        current = current.cause
      }
      return undefined
    },
    transport: (value) => (parameters) => {
      const instance = value(parameters)
      return {
        ...instance,
        async request(args, options) {
          try {
            return await instance.request(args, options)
          } catch (error) {
            if (prepares.has(args.method) && error instanceof Error) {
              const [request] = (args.params ?? []) as readonly unknown[]
              const deposit = from(request)
              // A transport can throw one error for several requests, so the latest one decides.
              if (deposit) refused.set(error, deposit)
              else refused.delete(error)
            }
            throw error
          }
        },
      } as ReturnType<Transport>
    },
  }
}

export declare namespace create {
  type ReturnType = {
    /**
     * Returns the deposit of the refused transaction that `error`, or an error in its causes,
     * refuses. Returns `undefined` for any other error.
     */
    of: (error: unknown) => Deposit | undefined
    /** Returns `value`, which records the deposit of each transaction that the node refuses to fill or estimate. */
    transport: (value: Transport) => Transport
  }
}

/**
 * Returns the deposit of the transaction request `request`, whose one call opens or tops up a
 * channel. Returns `undefined` for any other request, such as one that first swaps another token
 * into the deposit's, whose limit can be the spent one. The call can name any escrow, since a session
 * can use a custom one.
 *
 * @example
 * ```ts
 * const deposit = Deposit.from(request) // { amount: 50000n, token: '0x20c0…' }
 * ```
 */
export function from(request: unknown): Deposit | undefined {
  const { calls } = (request ?? {}) as { calls?: unknown }
  if (!Array.isArray(calls) || calls.length !== 1) return undefined
  const [call] = calls as readonly { data?: Hex.Hex | undefined }[]
  if (!call?.data) return undefined

  try {
    const { args, functionName } = decodeFunctionData({
      abi: Abis.tip20ChannelReserve,
      data: call.data,
    })
    if (functionName === 'open') return { amount: args[3], token: args[2] }
    if (functionName === 'topUp')
      return { amount: args[1], token: args[0].token }
    return undefined
  } catch {
    return undefined
  }
}
