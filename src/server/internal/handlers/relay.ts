import { AbiEvent, AbiFunction, Hex, RpcRequest, RpcResponse } from 'ox'
import { Transaction as core_Transaction } from 'ox/tempo'
import {
  type Address,
  BaseError,
  type Call,
  type Chain,
  type Client,
  createClient,
  decodeAbiParameters,
  formatUnits,
  http,
  HttpRequestError,
  isAddress,
  type Log,
  parseEventLogs,
  TimeoutError,
  type Transport,
  zeroAddress,
} from 'viem'
import type { LocalAccount } from 'viem/accounts'
import { readContract, simulateCalls } from 'viem/actions'
import { Abis, Actions, Addresses, Capabilities, Transaction, VirtualAddress } from 'viem/tempo'
import { tempo, tempoDevnet, tempoModerato } from 'viem/tempo/chains'

import * as ExecutionError from '../../../core/ExecutionError.js'
import * as Schema from '../../../core/Schema.js'
import { type Handler, from } from '../../Handler.js'
import * as Kv from '../../Kv.js'
import { cached } from '../kv.js'
import * as Tokenlist from '../tokenlist.js'
import * as FeeLiquidity from './feeLiquidity.js'
import * as Sponsorship from './sponsorship.js'
import * as Utils from './utils.js'

/** Default cache TTL in seconds (10 minutes) for the verified tokenlist. */
const defaultCacheTtl = 10 * 60

/**
 * Calldata bytes per batched `eth_call`. A Worker opens at most six connections at once, so viem's
 * 1 KB default split one fill's reads (e.g. a balance for each of 37 tokens) into calls that queued
 * ahead of the fill.
 */
const batchSize = 16 * 1024

/**
 * Instantiates a relay handler that proxies `eth_fillTransaction`
 * with wallet-aware enrichment (fee token resolution, simulation,
 * sponsorship, AMM resolution).
 *
 * @example
 * ```ts
 * import { Handler } from 'accounts/server'
 *
 * const handler = Handler.relay()
 *
 * // Plug handler into your server framework of choice:
 * createServer(handler.listener)              // Node.js
 * Bun.serve(handler)                          // Bun
 * Deno.serve(handler)                         // Deno
 * app.use(handler.listener)                   // Express
 * app.all('*', c => handler.fetch(c.req.raw)) // Hono
 * export const GET = handler.fetch            // Next.js
 * export const POST = handler.fetch           // Next.js
 * ```
 *
 * @example
 * With sponsorship
 *
 * ```ts
 * import { privateKeyToAccount } from 'viem/accounts'
 * import { Handler } from 'accounts/server'
 *
 * const handler = Handler.relay({
 *   feePayer: {
 *     account: privateKeyToAccount('0x...'),
 *   },
 * })
 * ```
 *
 * @param options - Options.
 * @returns Request handler.
 */
export function relay(options: relay.Options = {}): Handler {
  const {
    cacheTtl = defaultCacheTtl,
    chains = [tempo, tempoModerato, tempoDevnet],
    internal_allowUnsafeUrls = false,
    kv = Kv.memory(),
    onRequest,
    path = '/',
    resolveTokens,
    transports = {},
    ...rest
  } = options
  const feePayerOptions = options.feePayer

  // Resolves the verified tokenlist for `chainId`, sharing the KV cache with
  // `Handler.exchange` so a single `kv: Kv.cloudflare(env.KV)` covers both.
  // The relay only needs addresses, so map down from the full metadata.
  const getTokens = async (chainId: number): Promise<readonly Address[]> => {
    const tokens = await Tokenlist.fetch(chainId, kv, { cacheTtl, resolver: resolveTokens })
    return tokens.map((t) => t.address)
  }

  const features = {
    autoSwap: options.autoSwap ?? options.features === 'all',
    feeTokenResolution: options.resolveTokens ?? options.features === 'all',
    simulate: options.features === 'all',
  }

  const autoSwap = (() => {
    if (!features.autoSwap) return undefined
    if (options.autoSwap === false) return undefined
    return {
      slippage:
        (typeof options.autoSwap === 'object' ? options.autoSwap?.slippage : undefined) ?? 0.05,
    }
  })()

  const clients = new Map<number, Client>()
  for (const chain of chains) {
    const transport = transports[chain.id] ?? http()
    const chain_multicall = Utils.withMulticall3(chain)
    clients.set(
      chain.id,
      createClient({
        batch: {
          multicall: { batchSize, deployless: !chain_multicall.contracts?.multicall3 },
        },
        chain: chain_multicall,
        transport,
      }),
    )
  }

  function getClient(chainId?: number): Client {
    if (chainId) {
      const client = clients.get(chainId)
      if (!client) throw new Error(`Chain ${chainId} not configured`)
      return client
    }
    return clients.get(chains[0]!.id)!
  }

  async function handleRequest(
    request: RpcRequest.RpcRequest<Schema.Ox>,
    options?: { chainId?: number | undefined },
  ) {
    await onRequest?.(request)

    // Resolve chainId from: 1) explicit option (URL path), 2) first param object, 3) default chain.
    const params = 'params' in request && Array.isArray(request.params) ? request.params : []
    const first =
      typeof params[0] === 'object' && params[0]
        ? (params[0] as Record<string, unknown>)
        : undefined
    const chainId = Utils.resolveChainId(first?.chainId) ?? options?.chainId ?? chains[0]!.id
    const client = getClient(chainId)

    switch (request.method) {
      case 'eth_fillTransaction': {
        const parameters = params[0] as Record<string, unknown>
        const capabilities = (parameters.capabilities ?? {}) as Record<string, unknown>

        // Fee-token resolution and defaults need the token list, but a sponsored fill with a
        // known fee token doesn't, so the list loads alongside it. Token metadata comes from the
        // list once it has loaded.
        const tokenlist = Tokenlist.fetch(chainId, kv, { cacheTtl, resolver: resolveTokens })
        let tokens: readonly Tokenlist.Token[] | undefined
        void tokenlist.then(
          (value) => {
            tokens = value
          },
          () => {},
        )

        try {
          const from =
            typeof parameters.from === 'string' ? (parameters.from as Address) : undefined
          const requestFeeToken =
            typeof parameters.feeToken === 'string' ? (parameters.feeToken as Address) : undefined
          const externalFeePayerUrl =
            typeof parameters.feePayer === 'string'
              ? normalizeExternalFeePayerUrl(parameters.feePayer, {
                  allowUnsafe: internal_allowUnsafeUrls,
                })
              : undefined
          // A host's precheck can turn its own fee payer down before any sponsored fill. An app's
          // own fee payer URL is the authority for its fills, so it isn't prechecked.
          const precheck =
            feePayerOptions?.precheck && !externalFeePayerUrl && parameters.feePayer !== false
              ? Promise.resolve(feePayerOptions.precheck({ chainId, from }))
              : undefined
          void precheck?.catch(() => {})
          // Default to `true`. Dapps that don't render diffs can pass
          // `capabilities.balanceDiffs: false` to skip the post-fill
          // `tempo_simulateV1` round trip (~250-400ms).
          const requireBalanceDiffs = capabilities.balanceDiffs !== false

          const { feePayer: _feePayer, ...normalized } =
            Utils.normalizeFillTransactionRequest(parameters)

          // Simulation needs only the calls, so start it alongside the fill. It is used when the
          // fill keeps the requested calls (no swap prepended), and its failure only surfaces then.
          const calls_requested = extractCalls(normalized)
          const simulation_early =
            features.simulate && requireBalanceDiffs && calls_requested.length > 0
              ? simulate(client, {
                  account: from === zeroAddress ? undefined : from,
                  calls: calls_requested,
                  kv,
                })
              : undefined
          void simulation_early?.catch(() => {})

          const requestsSponsorship =
            (!!feePayerOptions || !!externalFeePayerUrl) &&
            parameters.feePayer !== false &&
            ((await precheck) ?? true)

          // When sponsoring, the sponsor's preferred fee token (if set)
          // overrides whatever the consumer asked for — the sponsor is
          // paying, so the sponsor picks. Falls back to the request's
          // feeToken otherwise.
          const sponsoredFeeToken = requestsSponsorship
            ? (feePayerOptions?.feeToken ?? requestFeeToken)
            : requestFeeToken

          const baseTx = {
            ...normalized,
            ...(typeof chainId !== 'undefined' ? { chainId } : {}),
            ...(sponsoredFeeToken ? { feeToken: sponsoredFeeToken } : {}),
          }

          let filled: Awaited<ReturnType<typeof fill>>
          let sponsored = false
          let feeToken = sponsoredFeeToken

          // Lazily resolve a swap source token when autoSwap needs one.
          const resolveFeeTokenForSwap = from
            ? async (insufficientToken: Address) =>
                resolveFeeToken(client, {
                  account: from,
                  feeToken: undefined,
                  kv,
                  tokens: (await tokenlist)
                    .map((t) => t.address)
                    .filter((t) => t.toLowerCase() !== insufficientToken.toLowerCase()),
                })
            : undefined

          // An unsponsored fill checks its automatic fee token's liquidity.
          const checksLiquidity = features.feeTokenResolution && !requestFeeToken

          async function fillUnsponsored() {
            // The liquidity check needs the recent producers' fee tokens: load them alongside the
            // token list.
            if (checksLiquidity) FeeLiquidity.prefetch(client, { kv })
            // When no sponsor will pay, prefer fee tokens the user actually
            // holds. Extend the configured token list with any TIP20 token
            // the transaction is calling — typically the token being
            // transferred — so a user transferring USDC.e can pay gas in
            // USDC.e even when the configured list defaults to pathUSD.
            const configuredTokens = (await tokenlist).map((t) => t.address)
            const unsponsoredTokens = [
              ...configuredTokens,
              ...callTargetTokens(baseTx).filter(
                (t) => !configuredTokens.some((rt) => rt.toLowerCase() === t.toLowerCase()),
              ),
            ]
            const excluded = new Set<string>()
            const balances = new Map<string, Promise<bigint>>()
            const liquidity = new Map<string, ReturnType<typeof FeeLiquidity.prepare>>()
            function prepareFeeToken(token: Address) {
              const key = token.toLowerCase()
              let pending = liquidity.get(key)
              if (!pending) {
                pending = FeeLiquidity.prepare(client, { token, kv })
                liquidity.set(key, pending)
                void pending.catch(() => {})
              }
              return pending
            }
            let liquidityError: Error | undefined
            for (;;) {
              const token = features.feeTokenResolution
                ? await resolveFeeToken(client, {
                    account: from,
                    feeToken: requestFeeToken,
                    kv,
                    tokens: unsponsoredTokens,
                    excluded,
                    balances,
                    prepareFeeToken,
                  })
                : requestFeeToken
              if (!token && liquidityError) throw liquidityError
              try {
                const result = await fill(client, {
                  autoSwap,
                  feeToken: token,
                  // Fee-token resolution already read these balances.
                  getBalance: (token) => balances.get(token.toLowerCase()),
                  kv,
                  tokens,
                  // So does a swap's source token.
                  resolveFeeToken: from
                    ? (insufficientToken) =>
                        resolveFeeToken(client, {
                          account: from,
                          balances,
                          kv,
                          tokens: configuredTokens.filter(
                            (t) => t.toLowerCase() !== insufficientToken.toLowerCase(),
                          ),
                        })
                    : undefined,
                  transaction: { ...normalized, chainId, ...(token ? { feeToken: token } : {}) },
                })
                // Estimation can succeed even when the fee AMM cannot settle
                // the fee. Check the filled maximum fee before asking for a signature.
                if (token && checksLiquidity) {
                  const { gas, maxFeePerGas } = result.transaction
                  if (
                    gas &&
                    maxFeePerGas &&
                    !(await (
                      await prepareFeeToken(token)
                    )((gas * maxFeePerGas + 10n ** 12n - 1n) / 10n ** 12n))
                  )
                    throw new Error('Insufficient liquidity in FeeAMM pool for transaction fee.')
                }
                return { result, token }
              } catch (error) {
                // Never change an explicit fee-token choice or retry unrelated failures.
                if (
                  !token ||
                  requestFeeToken ||
                  !features.feeTokenResolution ||
                  !(error instanceof Error) ||
                  !/insufficient liquidity in FeeAMM pool/i.test(error.message)
                )
                  throw error
                excluded.add(token.toLowerCase())
                liquidityError = error
              }
            }
          }

          // When the app provides its own fee payer URL, route the fill
          // through that service so it can sign the transaction. Redirects
          // aren't followed, so a 3xx response fails the fill: the checks
          // above only see the URL's own host, never a redirect target's.
          // They read the host as written and don't resolve it, so a name
          // that resolves to a private address still passes them.
          const fillClient = externalFeePayerUrl
            ? createClient({
                batch: client.batch,
                chain: client.chain,
                transport: http(externalFeePayerUrl, { fetchOptions: { redirect: 'manual' } }),
              })
            : client

          if (requestsSponsorship && (externalFeePayerUrl || !feePayerOptions?.validate)) {
            // Path A: sponsorship guaranteed — skip fee token resolution,
            // fill once with feePayer, then parallelize the rest. Taken when:
            //   - no validate is configured (no gating), OR
            //   - the app supplied its own external fee payer URL (that
            //     relay is the sponsorship authority — the wallet's own
            //     `validate` only governs the wallet's own fee payer).
            // Default to the chain's first token so the broadcast envelope
            // always carries a feeToken the chain can charge.
            if (!feeToken) feeToken = (await tokenlist)[0]?.address
            const transaction = {
              ...baseTx,
              feePayer: true,
              ...(feeToken ? { feeToken } : {}),
            }
            if (Sponsorship.isPreparedTransaction(transaction)) {
              filled = {
                transaction: Utils.normalizeTempoTransaction(transaction),
                sponsor: undefined,
              }
            } else {
              filled = await fill(fillClient, {
                autoSwap,
                chainClient: client,
                feeToken,
                kv,
                resolveFeeToken: resolveFeeTokenForSwap,
                transaction,
              })
              // The chain echoes feeToken: null for sponsored fills served
              // by viem clients that strip feeToken pre-sign; re-inject
              // before the spread in mergeCallsFromRequest drops it.
              if (
                feeToken &&
                filled?.transaction &&
                (filled.transaction as { feeToken?: Address | null }).feeToken == null
              )
                (filled.transaction as { feeToken?: Address }).feeToken = feeToken
            }
            sponsored = true
          } else if (requestsSponsorship && feePayerOptions?.validate) {
            // Path B: sponsorship possible but may be rejected.
            // Speculatively fill the sponsored variant, validate, and only
            // fall back to the unsponsored path on rejection. The accept
            // case (common) avoids the upfront `resolveFeeToken` round
            // trips and the second `eth_fillTransaction`.
            const sponsoredTx = { ...baseTx, feePayer: true }
            // Without a fee token the response defaults to the token list's first, so a
            // failure to load the list surfaces before `validate`, which may meter the fill.
            const ready = feeToken ? undefined : tokenlist

            if (Sponsorship.isPreparedTransaction(sponsoredTx)) {
              await ready
              // Already prepared — skip fills, just validate sponsorship.
              const prepared = {
                transaction: Utils.normalizeTempoTransaction(sponsoredTx),
                sponsor: undefined,
              }
              sponsored = await Sponsorship.shouldSponsor({
                sender: from,
                transaction: prepared.transaction,
                validate: feePayerOptions!.validate,
              })
              filled = prepared
            } else {
              const options = {
                autoSwap,
                chainClient: client,
                kv,
                resolveFeeToken: resolveFeeTokenForSwap,
              }
              const fill_sponsored = await fill(fillClient, {
                ...options,
                feeToken,
                transaction: sponsoredTx,
              })
              await ready
              sponsored = await Sponsorship.shouldSponsor({
                sender: from,
                transaction: fill_sponsored.transaction,
                validate: feePayerOptions!.validate,
              })
              if (sponsored) {
                filled = fill_sponsored
              } else {
                // Sponsor rejected — resolve fee token and fill unsponsored.
                const { result, token } = await fillUnsponsored()
                filled = result
                feeToken = token
              }
            }
          } else {
            // Path C: no sponsorship configured — resolve fee token, fill once.
            const { result, token } = await fillUnsponsored()
            filled = result
            feeToken = token
          }

          const transaction_filled = filled.transaction
          const swap = 'swap' in filled ? filled.swap : undefined
          if (!feeToken)
            feeToken =
              (transaction_filled.feeToken as Address | undefined) ?? (await tokenlist)[0]?.address

          // Parallelize: simulate, fee payer signing, and autoSwap metadata.
          const alreadySigned =
            'feePayerSignature' in transaction_filled &&
            transaction_filled.feePayerSignature != null

          const calls = extractCalls(transaction_filled)
          const [simulation, transaction_final, autoSwap_, virtualAddresses] = await Promise.all([
            // Simulate and compute balance diffs + fee.
            // When `capabilities.balanceDiffs` is `false`, skip simulate
            // and compute fee directly from cached metadata.
            (async () => {
              if (!features.simulate) return { balanceDiffs: undefined, fee: undefined }
              if (requireBalanceDiffs)
                return simulateAndParseDiffs(client, {
                  account: from,
                  calls,
                  swap,
                  feeToken,
                  gas: transaction_filled.gas,
                  kv,
                  maxFeePerGas: transaction_filled.maxFeePerGas,
                  simulation: sameCalls(calls, calls_requested) ? simulation_early : undefined,
                  tokens,
                })
              const fee = await computeFee(client, {
                feeToken,
                gas: transaction_filled.gas,
                kv,
                maxFeePerGas: transaction_filled.maxFeePerGas,
              }).catch(() => undefined)
              return { balanceDiffs: undefined, fee }
            })(),
            // Sign as fee payer (if sponsored and not already signed).
            (async () => {
              // An app's own fee payer URL is the sponsorship authority, so its fill must come
              // back signed. Signing it here would spend this relay's fee payer without `validate`.
              if (externalFeePayerUrl && !alreadySigned)
                throw new RpcResponse.InvalidParamsError({
                  message: 'The app fee payer did not sign the transaction.',
                })
              if (!(sponsored && feePayerOptions && !alreadySigned)) return transaction_filled
              return Sponsorship.sign({
                account: feePayerOptions.account,
                sender: from,
                transaction: transaction_filled,
              })
            })(),
            // Resolve autoSwap metadata (when AMM path was taken).
            resolveAutoSwapMetadata(client, { autoSwap, kv, swap }),
            // Resolve virtual-address recipients so wallets can show the
            // eventual master address before signing.
            resolveVirtualAddresses(client, { calls }),
          ])
          const { balanceDiffs, fee } = simulation

          const sponsor = (() => {
            if (!sponsored) return undefined
            // App-provided fee payer: relay back the sponsor from the upstream response.
            if (externalFeePayerUrl) return filled.sponsor
            if (feePayerOptions) return Sponsorship.getSponsor(feePayerOptions)
            return filled.sponsor
          })()

          return RpcResponse.from(
            {
              result: {
                ...(sponsor ? { sponsor } : {}),
                tx: core_Transaction.toRpc(transaction_final as core_Transaction.Transaction),
                capabilities: {
                  balanceDiffs,
                  fee,
                  sponsored: !!sponsor,
                  ...(sponsor ? { sponsor } : {}),
                  ...(autoSwap_ ? { autoSwap: autoSwap_ } : {}),
                  ...(virtualAddresses ? { virtualAddresses } : {}),
                },
              },
            },
            { request },
          )
        } catch (error) {
          if (!(error instanceof Error)) return Utils.rpcErrorJson(request, error)
          if (capabilities.errors !== true) return Utils.rpcErrorJson(request, error)

          const revert = ExecutionError.parse(error)

          const parameters = request.params[0]
          const stub = {
            from: parameters.from,
            to: parameters.to ?? null,
            gas: '0x0',
            nonce: '0x0',
            value: '0x0',
            maxFeePerGas: '0x0',
            maxPriorityFeePerGas: '0x0',
          }

          if (revert?.errorName === 'InsufficientBalance') {
            const args = revert.args as [bigint, bigint, Address]
            const [available, required, token] = args

            const normalized = Utils.normalizeFillTransactionRequest(parameters)

            // Simulate from zero address for optimistic balance diffs, alongside
            // the metadata of the missing token.
            const optimisticCalls = normalized ? extractCalls(normalized) : undefined
            const [{ balanceDiffs }, virtualAddresses, metadata] = await Promise.all([
              optimisticCalls
                ? simulateAndParseDiffs(client, {
                    account: zeroAddress,
                    calls: optimisticCalls,
                    kv,
                  })
                : { balanceDiffs: undefined },
              optimisticCalls
                ? resolveVirtualAddresses(client, { calls: optimisticCalls })
                : undefined,
              resolveTokenMetadata(client, { token, kv }).catch(() => undefined),
            ])

            // Re-key balance diffs from zero address to the real sender.
            const senderDiffs =
              parameters.from && balanceDiffs
                ? { [parameters.from]: balanceDiffs[zeroAddress] ?? [] }
                : balanceDiffs

            const deficit = required - available
            return RpcResponse.from(
              {
                result: {
                  tx: stub,
                  capabilities: {
                    balanceDiffs: senderDiffs,
                    error: ExecutionError.serialize(revert),
                    requireFunds: metadata
                      ? {
                          amount: Hex.fromNumber(deficit) as `0x${string}`,
                          decimals: metadata.decimals,
                          formatted: formatUnits(deficit, metadata.decimals),
                          token,
                          symbol: metadata.symbol,
                        }
                      : undefined,
                    sponsored: false,
                    ...(virtualAddresses ? { virtualAddresses } : {}),
                  },
                },
              },
              { request },
            )
          }

          const normalized = Utils.normalizeFillTransactionRequest(parameters)
          const virtualAddresses = normalized
            ? await resolveVirtualAddresses(client, { calls: extractCalls(normalized) }).catch(
                () => undefined,
              )
            : undefined

          return RpcResponse.from(
            {
              result: {
                tx: stub,
                capabilities: {
                  error: ExecutionError.serialize(revert),
                  sponsored: false,
                  ...(virtualAddresses ? { virtualAddresses } : {}),
                },
              },
            },
            { request },
          )
        }
      }

      // @ts-expect-error
      case 'eth_signRawTransaction':
      case 'eth_sendRawTransaction':
      case 'eth_sendRawTransactionSync': {
        try {
          const serialized = params[0]
          if (!feePayerOptions) {
            // eth_signRawTransaction is a signing method that only the
            // relay can fulfill — forwarding it to the RPC node returns
            // an opaque "Method not found". Return an actionable error.
            if ((request as { method: string }).method === 'eth_signRawTransaction') {
              return RpcResponse.from(
                {
                  error: {
                    code: -32601,
                    message:
                      'eth_signRawTransaction requires a fee payer to be configured on the relay. ' +
                      'Set the `feePayer` option in `Handler.relay()` to enable transaction sponsorship.',
                  },
                } as never,
                { request } as never,
              )
            }
            const result = await client.request(request as never)
            return RpcResponse.from({ result }, { request })
          }

          if (
            typeof serialized !== 'string' ||
            !Sponsorship.requestsRawSponsorship(serialized as `0x${string}`)
          ) {
            const result = await client.request(request as never)
            return RpcResponse.from({ result }, { request })
          }

          const result = await Sponsorship.handleRawTransaction({
            account: feePayerOptions.account,
            feeToken: feePayerOptions.feeToken,
            getFeeToken: async (chainId) => (await getTokens(chainId))[0],
            getClient,
            method: request.method as Sponsorship.handleRawTransaction.Options['method'],
            request: { params: 'params' in request ? request.params : undefined },
            validate: feePayerOptions.validate,
          })
          return RpcResponse.from({ result } as never, { request } as never)
        } catch (error) {
          return Utils.rpcErrorJson(request, error)
        }
      }

      default: {
        try {
          const result = await client.request(request as never)
          return RpcResponse.from({ result }, { request })
        } catch (error) {
          return Utils.rpcErrorJson(request, error)
        }
      }
    }
  }

  const router = from(rest)

  async function handlePost(c: { req: { raw: Request; param: (key: string) => string } }) {
    const chainId = Utils.resolveChainId(c.req.param('chainId'))
    const body = await c.req.raw.json()
    const isBatch = Array.isArray(body)

    if (!isBatch) {
      const request = RpcRequest.from(body as never) as RpcRequest.RpcRequest<Schema.Ox>
      return Response.json(await handleRequest(request, { chainId }))
    }

    const responses = await Promise.all(
      (body as unknown[]).map((item) =>
        handleRequest(RpcRequest.from(item as never) as RpcRequest.RpcRequest<Schema.Ox>, {
          chainId,
        }),
      ),
    )
    return Response.json(responses)
  }

  router.post(path, handlePost as never)
  router.post(`${path === '/' ? '' : path}/:chainId`, handlePost as never)

  return router
}

export namespace relay {
  export type Options = from.Options & {
    /**
     * Auto-swap options.
     */
    autoSwap?:
      | false
      | {
          /** Slippage tolerance (e.g. 0.05 = 5%). @default 0.05 */
          slippage?: number | undefined
        }
      | undefined
    /**
     * TTL in seconds for cached `resolveTokens` results.
     * @default 600 (10 minutes)
     */
    cacheTtl?: number | undefined
    /**
     * Supported chains. The handler resolves the client based on the
     * `chainId` in the incoming transaction.
     * @default [tempo, tempoModerato, tempoDevnet]
     */
    chains?: readonly [Chain, ...Chain[]] | undefined
    /**
     * Fee payer / sponsor configuration. When provided, the relay will
     * sign `feePayerSignature` on the filled transaction.
     */
    feePayer?:
      | {
          /** Account to use as the fee payer. */
          account: LocalAccount
          /** Preferred fee token the sponsor wants to pay fees in. */
          feeToken?: Address | undefined
          /**
           * Checks a fill's sender and chain before the relay fills it for sponsorship. Return
           * `false` to fill it unsponsored right away, skipping the sponsored fill that
           * `validate` would reject. Keep it cheap: the fill waits for it. `validate` still
           * approves each filled transaction, and raw transactions are not prechecked.
           */
          precheck?:
            | ((request: {
                /** Chain the transaction is filled for. */
                chainId: number
                /** Sender, when the request names one. */
                from?: Address | undefined
              }) => boolean | Promise<boolean>)
            | undefined
          /**
           * Validates whether to sponsor the transaction. When omitted, all
           * transactions are sponsored. Return `false` to reject sponsorship.
           */
          validate?:
            | ((request: Transaction.TransactionRequest) => boolean | Promise<boolean>)
            | undefined
          /** Sponsor display name returned from `eth_fillTransaction`. */
          name?: string | undefined
          /** Sponsor URL returned from `eth_fillTransaction`. */
          url?: string | undefined
        }
      | undefined
    /**
     * Relay features.
     *
     * - `'all'` — enables fee token resolution, auto-swap,
     *   fee payer, and simulation (balance diffs + fee breakdown).
     * - `undefined` (default) — only fee payers.
     */
    features?: 'all' | undefined
    /**
     * Allows app-provided external fee payer URLs to use non-HTTPS protocols
     * or local/private hosts. Intended only for trusted development setups.
     * @default false
     */
    internal_allowUnsafeUrls?: boolean | undefined
    /**
     * Kv store used to cache `resolveTokens` results across requests.
     * Provide `Kv.cloudflare(env.KV)` for cross-instance caching, or omit
     * for an in-process LRU.
     * @default Kv.memory()
     */
    kv?: Kv.Kv | undefined
    /** Function to call before handling the request. */
    onRequest?: ((request: RpcRequest.RpcRequest) => Promise<void>) | undefined
    /** Path to use for the handler. @default "/" */
    path?: string | undefined
    /**
     * Resolves the list of known tokens for a chain. The relay checks
     * `balanceOf` for each token and picks the one with the highest balance
     * during fee token resolution.
     * @default Fetches `https://tokenlist.tempo.xyz/list/:chainId`
     */
    resolveTokens?:
      | ((chainId: number) => readonly Tokenlist.Token[] | Promise<readonly Tokenlist.Token[]>)
      | undefined
    /** Transports keyed by chain ID. Defaults to `http()` for each chain. */
    transports?: Record<number, Transport> | undefined
  }
}

// TODO: cleanup
async function fill(client: Client, options: fill.Options) {
  const { autoSwap, feeToken, kv, tokens, transaction: request } = options

  // Skip re-formatting if already in RPC format (e.g. from viem's fillTransaction).
  const format = (value: Record<string, unknown>) =>
    value.type === '0x76' ? value : Utils.formatFillTransactionRequest(client, value)

  // Re-fill the transaction with prepended swap calls so the user can
  // mint the missing `insufficientToken` (typically the fee token) from
  // a token they already hold. Returns null if no source token is
  // available or autoSwap is disabled.
  async function fillWithSwap(insufficientToken: Address, deficit: bigint) {
    if (!autoSwap) return null
    const sourceToken =
      feeToken && feeToken.toLowerCase() !== insufficientToken.toLowerCase()
        ? feeToken
        : await options.resolveFeeToken?.(insufficientToken)
    if (!sourceToken || sourceToken.toLowerCase() === insufficientToken.toLowerCase()) return null

    const maxAmountIn = deficit + (deficit * BigInt(Math.round(autoSwap.slippage * 1000))) / 1000n
    const originalCalls = (request.calls as Call[] | undefined) ?? []
    const swapCalls = buildSwapCalls(sourceToken, insufficientToken, deficit, maxAmountIn)

    const result = await client.request({
      method: 'eth_fillTransaction',
      params: [
        format({
          ...request,
          calls: [...swapCalls, ...originalCalls],
        }) as never,
      ],
    })
    const sponsor = (result as Record<string, any>).capabilities?.sponsor as
      | { address: Address; name?: string; url?: string }
      | undefined
    const mergedTx = mergeCallsFromRequest(result.tx as Record<string, unknown>, {
      ...request,
      calls: [...swapCalls, ...originalCalls],
    })
    return {
      transaction: Utils.normalizeTempoTransaction(mergedTx),
      sponsor,
      swap: {
        calls: swapCalls,
        tokenIn: sourceToken,
        tokenOut: insufficientToken,
        amountOut: deficit,
        maxAmountIn,
      },
    }
  }

  // The node's `eth_fillTransaction` may pick a fee token the user
  // doesn't yet hold (e.g. one this transaction will mint via a
  // swap). Tempo's gas check runs before the calls execute, so the
  // tx would revert at broadcast with `have 0 want N`. Check the sender's
  // pre-tx balance against the computed gas cost. A sponsored fill's fee
  // comes from the fee payer, so its sender's balance doesn't matter:
  // the relay only returns one once the fee payer signs, and refills
  // without `feePayer` when it won't.
  const sender = autoSwap && !request.feePayer ? (request.from as Address | undefined) : undefined
  function getBalance(token: Address) {
    return options.getBalance?.(token) ?? readBalance(client, { account: sender!, token })
  }
  /** A fee token's decimals, from the token list when it lists the token. */
  function getDecimals(token: Address) {
    const listed = getListed(tokens, token)
    if (listed) return Promise.resolve(listed.decimals)
    return resolveTokenMetadata(client, { token, kv }).then(
      ({ decimals }) => decimals,
      () => undefined,
    )
  }
  // A fee token known before the fill is read alongside it.
  const balance_early =
    sender && feeToken
      ? { balance: getBalance(feeToken), decimals: getDecimals(feeToken), token: feeToken }
      : undefined

  try {
    const formatted = format(request)
    const result = await client.request({
      method: 'eth_fillTransaction',
      params: [formatted as never],
    })
    // FIXME: node estimates gas with secp256k1 dummy sig + null feePayerSignature.
    // Actual tx has larger keychain/webAuthn sigs + real fee payer sig, costing
    // more intrinsic gas. Mirror the bump from viem's tempo chainConfig.
    // Skip if another relay already bumped (indicated by feePayerSignature).
    // @ts-expect-error
    if (result.tx.gas && request.feePayer && !result.tx.feePayerSignature)
      result.tx.gas = Hex.fromNumber(BigInt(result.tx.gas) + 20_000n)
    const upstreamCapabilities = (result as { capabilities?: Record<string, unknown> }).capabilities
    const sponsor = upstreamCapabilities?.sponsor as
      | { address: Address; name?: string; url?: string }
      | undefined
    // External fee-payer relays surface chain reverts (e.g. InsufficientBalance,
    // InsufficientAllowance) inside `capabilities.error` with a stub `tx`
    // instead of throwing. Re-throw all upstream errors so the outer handler
    // either recovers via autoSwap (InsufficientBalance) or propagates the
    // error to the caller. Without this, the wallet would otherwise sign the
    // zero-stub tx with its own fee payer and broadcast garbage.
    const upstreamError = upstreamCapabilities?.error as
      | { errorName?: string; message?: string; data?: `0x${string}` }
      | undefined
    if (upstreamError) {
      const synthetic = new Error(
        upstreamError.message ?? upstreamError.errorName ?? 'UpstreamRevert',
      )
      synthetic.name = 'UpstreamRevertError'
      ;(synthetic as { data?: `0x${string}` | undefined }).data = upstreamError.data
      throw synthetic
    }
    // Reconstruct a `swap` shape from upstream's `capabilities.autoSwap` so the
    // wallet relay's outer code can re-resolve autoSwap metadata locally —
    // otherwise upstream-driven swaps are silently dropped from the response.
    const swap = extractSwapFromCapabilities(upstreamCapabilities?.autoSwap)
    // The chain's `eth_fillTransaction` doesn't echo back `calls`, so merge
    // them in from the original request before normalizing — otherwise the
    // typed envelope built for sponsorship signing throws CallsEmptyError.
    const mergedTx = mergeCallsFromRequest(result.tx as Record<string, unknown>, request)

    // If the sender is short, autoSwap a token they do hold into the fee token.
    if (sender && !swap) {
      const resolvedFeeToken = ((mergedTx.feeToken as Address | undefined) ?? feeToken) as
        | Address
        | undefined
      const gas = mergedTx.gas ? BigInt(mergedTx.gas as `0x${string}`) : 0n
      const maxFeePerGas = mergedTx.maxFeePerGas
        ? BigInt(mergedTx.maxFeePerGas as `0x${string}`)
        : 0n
      if (resolvedFeeToken && gas > 0n && maxFeePerGas > 0n) {
        const early =
          balance_early?.token.toLowerCase() === resolvedFeeToken.toLowerCase()
            ? balance_early
            : undefined
        const [balance, decimals] = await Promise.all([
          early?.balance ?? getBalance(resolvedFeeToken),
          early?.decimals ?? getDecimals(resolvedFeeToken),
        ])
        if (decimals !== undefined) {
          const requiredFee = (gas * maxFeePerGas) / 10n ** BigInt(Math.max(0, 18 - decimals))
          if (balance < requiredFee) {
            // Best-effort: if the swap itself can't be filled (e.g. the
            // source token also has insufficient balance), fall through
            // and return the original tx with the resolved feeToken
            // rather than failing the whole request.
            const swapResult = await fillWithSwap(resolvedFeeToken, requiredFee - balance).catch(
              () => null,
            )
            if (swapResult) return swapResult
          }
        }
      }
    }

    return {
      transaction: Utils.normalizeTempoTransaction(mergedTx),
      sponsor,
      ...(swap ? { swap } : {}),
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    if (!autoSwap) throw error

    const revert = ExecutionError.parse(error)
    if (revert?.errorName !== 'InsufficientBalance') throw error

    const [available, required, token] = revert.args
    if (typeof available === 'undefined' || typeof required === 'undefined' || !token) throw error

    // Any call can revert with `InsufficientBalance` and arbitrary arguments, so the
    // revert only says a swap may help. Swap only for a single TIP-20 transfer whose
    // token and amount match it, from the sender's balance on the configured chain.
    const shortfall = await getTransferShortfall(options.chainClient ?? client, {
      calls: request.calls as readonly Call[] | undefined,
      from: request.from as Address | undefined,
      token: token as Address,
    })
    if (!shortfall) throw error
    if (shortfall.amount !== required || shortfall.balance !== available) throw error

    const swapResult = await fillWithSwap(token as Address, shortfall.amount - shortfall.balance)
    if (!swapResult) throw error
    return swapResult
  }
}

/**
 * The amount and the sender's balance of a fill that is a single TIP-20 `transfer` or
 * `transferWithMemo` of `token` it can't cover, or `undefined` for any other fill.
 */
async function getTransferShortfall(client: Client, options: getTransferShortfall.Options) {
  const { calls, from, token } = options
  if (!from || calls?.length !== 1) return undefined

  const [call] = calls
  if (!call?.to || !call.data || call.to.toLowerCase() !== token.toLowerCase()) return undefined
  if (call.value && BigInt(call.value) !== 0n) return undefined

  const amount = (() => {
    const selector = Hex.slice(call.data, 0, 4).toLowerCase()
    try {
      if (selector === AbiFunction.getSelector(transfer))
        return AbiFunction.decodeData(transfer, call.data)[1]
      if (selector === AbiFunction.getSelector(transferWithMemo))
        return AbiFunction.decodeData(transferWithMemo, call.data)[1]
    } catch {}
    return undefined
  })()
  if (typeof amount !== 'bigint') return undefined

  const balance = await readContract(client, {
    abi: [balanceOf],
    address: token,
    args: [from],
    functionName: 'balanceOf',
  }).catch(() => undefined)
  if (typeof balance !== 'bigint' || balance >= amount) return undefined

  return { amount, balance }
}

declare namespace getTransferShortfall {
  type Options = {
    calls?: readonly Call[] | undefined
    from?: Address | undefined
    token: Address
  }
}

declare namespace fill {
  type Options = {
    autoSwap?: { slippage: number } | undefined
    /**
     * The configured chain's client, when the fill goes through another client (e.g. an
     * app's own fee payer URL). Balances that gate an automatic swap are read from it.
     */
    chainClient?: Client | undefined
    feeToken?: Address | undefined
    /**
     * The sender's balance of a token, when already read (e.g. during fee-token resolution).
     * Only unsponsored fills read it.
     */
    getBalance?: ((token: Address) => Promise<bigint> | undefined) | undefined
    kv?: Kv.Kv | undefined
    resolveFeeToken?: ((insufficientToken: Address) => Promise<Address | undefined>) | undefined
    /** The token list, whose decimals spare a metadata read. */
    tokens?: readonly Tokenlist.Token[] | undefined
    transaction: Record<string, unknown>
  }
}

/**
 * Reads `account`'s balance of `token`, or `0n` when the read fails. `Actions.token.getBalance`
 * would also read the token's decimals, which the relay doesn't use.
 */
function readBalance(client: Client, options: { account: Address; token: Address }) {
  const { account, token } = options
  return readContract(client, {
    abi: [balanceOf],
    address: token,
    args: [account],
    functionName: 'balanceOf',
  }).catch(() => 0n)
}

/** TIP-20 `balanceOf`, resolved once rather than looked up in the TIP-20 ABI on every read. */
const balanceOf = AbiFunction.fromAbi(Abis.tip20, 'balanceOf')

/** TIP-20 `transfer` and `transferWithMemo`, the only calls whose shortfall the relay swaps for. */
const transfer = AbiFunction.fromAbi(Abis.tip20, 'transfer')
const transferWithMemo = AbiFunction.fromAbi(Abis.tip20, 'transferWithMemo')

async function resolveFeeToken(
  client: Client,
  options: resolveFeeToken.Options,
): Promise<Address | undefined> {
  const { feeToken, account, kv, tokens } = options
  if (feeToken) return feeToken
  if (!account) return undefined
  const sender = account

  function getBalance(token: Address) {
    const key = token.toLowerCase()
    const pending = options.balances?.get(key)
    if (pending) return pending
    const balance = readBalance(client, { account: sender, token })
    options.balances?.set(key, balance)
    // Only a token the sender holds can pay the fee, so only its reserves are worth reading.
    void balance.then((amount) => {
      if (amount > 0n) options.prepareFeeToken?.(token)
    })
    return balance
  }

  // Cache the user's preferred fee token for `userTokenCacheTtl` seconds.
  // The on-chain preference rarely changes; a short TTL avoids the
  // ~150-250ms `userTokens` multicall on every unsponsored fill while
  // still picking up updates within a minute. The cached value is just a
  // hint — if the user's balance is 0 we fall back to the highest-balance
  // token from the configured list.
  const getUserToken = () => Actions.fee.getUserToken(client, { account }).catch(() => null)
  const userTokenPromise = kv
    ? cached(
        kv,
        `fee.userToken:${client.chain?.id ?? 0}:${account.toLowerCase()}`,
        async () => {
          const result = await getUserToken()
          return result ? { address: result.address } : null
        },
        { ttl: options.userTokenCacheTtl ?? 60 },
      )
    : getUserToken()

  const [userToken, balances] = await Promise.all([
    userTokenPromise,
    tokens
      ? Promise.all(
          tokens.map(async (token) => ({
            address: token,
            balance: await getBalance(token),
          })),
        )
      : [],
  ])

  // If on-chain preference is set and user has balance, use it.
  if (userToken && !options.excluded?.has(userToken.address.toLowerCase())) {
    const match = balances.find(
      (b) => b.address.toLowerCase() === userToken.address.toLowerCase() && b.balance > 0n,
    )
    if (match) return userToken.address

    // Token list may not include the preference — check on-chain directly.
    if (!match) {
      try {
        if ((await getBalance(userToken.address)) > 0n) return userToken.address
      } catch {}
    }
  }

  // Pick the token with the highest balance.
  let best: { address: Address; balance: bigint } | undefined
  for (const asset of balances) {
    if (asset.balance <= 0n) continue
    if (options.excluded?.has(asset.address.toLowerCase())) continue
    if (!best || asset.balance > best.balance) best = asset
  }
  if (best) return best.address
}

declare namespace resolveFeeToken {
  type Options = {
    feeToken?: Address | undefined
    account?: Address | undefined
    kv?: Kv.Kv | undefined
    tokens?: readonly Address[] | undefined
    excluded?: Set<string> | undefined
    balances?: Map<string, Promise<bigint>> | undefined
    /** Starts reading the fee reserves of a token the sender holds. */
    prepareFeeToken?: ((token: Address) => void) | undefined
    /** TTL in seconds for the cached `userTokens` lookup. @default 60 */
    userTokenCacheTtl?: number | undefined
  }
}

/**
 * Extracts unique TIP20 token addresses (Tempo `0x20c0…` prefix) that the
 * transaction's calls target. Used as fallback fee-token candidates so a
 * user transferring a token they hold can pay gas in that token even when
 * the configured fee-token list defaults to one they don't hold.
 */
function callTargetTokens(transaction: Record<string, unknown>): readonly Address[] {
  const calls = transaction.calls as readonly { to?: Address }[] | undefined
  if (!calls) return []
  const out: Address[] = []
  const seen = new Set<string>()
  for (const c of calls) {
    if (!c.to) continue
    const lower = c.to.toLowerCase()
    if (!lower.startsWith('0x20c0')) continue
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(c.to)
  }
  return out
}

// TODO: Replace with viem's Tempo fillTransaction capability type once released.
type VirtualAddresses = Record<Address, Address | null>

async function resolveVirtualAddresses(
  client: Client,
  options: { calls: readonly Call[] },
): Promise<VirtualAddresses | undefined> {
  const targets = getVirtualAddressTargets(options.calls)
  if (targets.length === 0) return undefined

  const masters = new Map<string, { addresses: Address[]; masterId: Hex.Hex }>()
  for (const address of targets) {
    const { masterId } = VirtualAddress.parse(address)
    const lower = masterId.toLowerCase()
    const entry = masters.get(lower) ?? { addresses: [], masterId }
    entry.addresses.push(address)
    masters.set(lower, entry)
  }

  const entries = await Promise.all(
    [...masters.values()].map(async ({ addresses, masterId }) => {
      const master = await Actions.virtualAddress.getMasterAddress(client, { masterId })
      return addresses.map((address) => [address, master] as const)
    }),
  )
  return Object.fromEntries(entries.flat()) as VirtualAddresses
}

function getVirtualAddressTargets(calls: readonly Call[]): readonly Address[] {
  const targets = new Set<Address>()
  for (const call of calls) {
    for (const address of [call.to, decodeTransferRecipient(call.data)]) {
      if (!address || !isAddress(address) || !VirtualAddress.isVirtual(address)) continue
      targets.add(address.toLowerCase() as Address)
    }
  }
  return [...targets]
}

function decodeTransferRecipient(data?: string | undefined): Address | undefined {
  if (!data) return undefined
  // Matched case-sensitively, like viem's `decodeFunctionData`.
  const transfer = transferFunctions.get(data.slice(0, 10) as Hex.Hex)
  if (!transfer) return undefined
  try {
    const args = decodeAbiParameters(
      transfer.inputs,
      `0x${data.slice(10)}` as Hex.Hex,
    ) as readonly unknown[]
    const recipient = args[transfer.recipient]
    if (typeof recipient === 'string') return recipient as Address
  } catch {}
  return undefined
}

/**
 * TIP-20 transfers by selector, with the index of their recipient argument.
 * `decodeFunctionData` would hash the selector of every TIP-20 function
 * before the match on each call.
 */
const transferFunctions = new Map(
  (
    [
      ['transfer', 0],
      ['transferWithMemo', 0],
      ['transferFrom', 1],
      ['transferFromWithMemo', 1],
    ] as const
  ).map(([name, recipient]) => {
    const abiFunction = AbiFunction.fromAbi(Abis.tip20, name)
    return [
      AbiFunction.getSelector(abiFunction),
      { inputs: abiFunction.inputs, recipient },
    ] as const
  }),
)

// TODO: cleanup/remove
function extractCalls(transaction: Record<string, unknown>): readonly Call[] {
  const calls = transaction.calls as readonly Call[] | undefined
  if (calls && calls.length > 0)
    return calls.map((c) => ({
      ...(c.to ? { to: c.to } : {}),
      ...(c.data ? { data: c.data } : {}),
      ...(c.value ? { value: c.value } : {}),
    })) as readonly Call[]
  return [
    {
      ...(transaction.to ? { to: transaction.to as Address } : {}),
      ...(transaction.data ? { data: transaction.data as `0x${string}` } : {}),
      ...(transaction.value ? { value: transaction.value as bigint } : {}),
    },
  ] as readonly Call[]
}

/** Whether two call lists are the same calls, whatever the encoding of their values. */
function sameCalls(a: readonly Call[], b: readonly Call[]) {
  const value = (v: unknown) =>
    typeof v === 'bigint' ? v : typeof v === 'string' && v !== '0x' ? BigInt(v) : 0n
  return (
    a.length === b.length &&
    a.every(
      (call, i) =>
        call.to?.toLowerCase() === b[i]!.to?.toLowerCase() &&
        (call.data ?? '0x').toLowerCase() === (b[i]!.data ?? '0x').toLowerCase() &&
        value(call.value) === value(b[i]!.value),
    )
  )
}

// TODO: cleanup/remove
async function simulate(client: Client, options: simulate.Options) {
  const { account, calls, kv } = options
  // Whether the node serves `tempo_simulateV1`, as last seen. Nodes without it answer every fill
  // with "method not found", so skip it for a while once seen rather than spend a round trip on
  // it each time. Support is recorded too: a store answers a key it holds from memory, where a
  // missing key costs a shared store a remote read before every simulation.
  const support = `simulate.tempoV1:${client.chain?.id ?? 0}`
  async function fallback() {
    const { results } = await simulateCalls(client, {
      ...(account ? { account } : {}),
      calls: calls as Call[],
    })
    return { results, tokenMetadata: undefined }
  }
  const supported = kv ? await kv.get<boolean>(support).catch(() => undefined) : undefined
  if (supported === false) return fallback()
  try {
    // Probe without retries: a node behind a method filter refuses with HTTP 403, which viem
    // retries with backoff (~1 s) before the fallback below can run.
    const result = await Actions.simulate.simulateCalls(
      {
        ...client,
        request: (args, options) => client.request(args as never, { ...options, retryCount: 0 }),
      } as typeof client,
      {
        ...(account ? { account } : {}),
        calls: calls as Call[],
        traceTransfers: true,
      },
    )
    if (supported !== true) void kv?.set(support, true, { ttl: 10 * 60 }).catch(() => {})
    return result
  } catch (error) {
    // TODO: Remove fallback once all nodes support tempo_simulateV1.
    // Fall back to viem's simulateCalls (eth_simulateV1) if the Tempo
    // method (tempo_simulateV1) is not supported.
    const code =
      (error as { code?: number | undefined }).code ??
      (error as { cause?: { code?: number | undefined } | undefined }).cause?.code
    if (code === -32601) {
      await kv?.set(support, false, { ttl: 10 * 60 }).catch(() => {})
      return fallback()
    }
    // A transient transport failure (the probe got no retries) falls back to
    // `eth_simulateV1`, which keeps viem's retries. Execution errors still throw.
    if (
      error instanceof BaseError &&
      error.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError)
    )
      return fallback()
    throw error
  }
}

declare namespace simulate {
  type Options = {
    account?: Address | undefined
    calls: readonly Call[]
    kv?: Kv.Kv | undefined
  }
}

async function simulateAndParseDiffs(client: Client, options: simulateAndParseDiffs.Options) {
  const { account, calls, swap, feeToken, gas, kv, maxFeePerGas, tokens } = options

  try {
    const { results, tokenMetadata } = await (options.simulation ??
      simulate(client, {
        account: account === zeroAddress ? undefined : account,
        calls,
        kv,
      }))

    // Collect all logs across all call results.
    const logs: (typeof results)[number]['logs'] = []
    for (const result of results as { logs?: (typeof logs)[number][] | undefined }[])
      if (result.logs) logs.push(...result.logs)

    // Compute fee breakdown alongside the balance diffs.
    const fee = computeFee(client, {
      feeToken,
      gas,
      kv,
      maxFeePerGas,
      tokenMetadata: tokenMetadata as never,
      tokens,
    }).catch(() => undefined)

    // Build per-token balance diffs relative to the sender.
    const balanceDiffs = account
      ? await buildBalanceDiffs(client, {
          account,
          kv,
          logs,
          swap,
          tokenMetadata: tokenMetadata as never,
          tokens,
        })
      : {}

    return { balanceDiffs, fee: await fee }
  } catch {
    // Simulation failures should not block the fill response —
    // return empty diffs with fee computed from transaction fields.
    const fee = await computeFee(client, { feeToken, gas, kv, maxFeePerGas })
    return { balanceDiffs: undefined, fee }
  }
}

declare namespace simulateAndParseDiffs {
  type Options = {
    account?: Address | undefined
    calls: readonly Call[]
    swap?: { tokenIn: Address; tokenOut: Address } | undefined
    feeToken?: Address | undefined
    gas?: bigint | undefined
    kv?: Kv.Kv | undefined
    maxFeePerGas?: bigint | undefined
    /** A simulation of `calls` already in flight, started before the fill. */
    simulation?: ReturnType<typeof simulate> | undefined
    /** The token list, whose decimals spare a metadata read. */
    tokens?: readonly Tokenlist.Token[] | undefined
  }
}

async function buildBalanceDiffs(client: Client, options: buildBalanceDiffs.Options) {
  const { account, kv, logs, swap, tokenMetadata, tokens } = options
  const accountLower = account.toLowerCase()
  const dexLower = Addresses.stablecoinDex.toLowerCase()
  const swapTokenIn = swap?.tokenIn.toLowerCase()
  const swapTokenOut = swap?.tokenOut.toLowerCase()

  const transferLogs = parseEventLogs({
    abi: [transferEvent],
    eventName: 'Transfer',
    logs,
  })
  const approvalLogs = parseEventLogs({
    abi: [approvalEvent],
    eventName: 'Approval',
    logs,
  })

  // Track net movement per token: incoming vs outgoing.
  const tokenMap = new Map<
    string,
    { incoming: bigint; outgoing: bigint; recipients: Set<Address>; token: Address }
  >()

  // Track total transferred per (token, spender) so we can suppress covered approvals.
  const transferredBySpender = new Map<string, bigint>()

  for (const log of transferLogs) {
    const token = log.address.toLowerCase()
    const fromLower = log.args.from.toLowerCase()
    const toLower = log.args.to.toLowerCase()

    // Skip swap-related transfers (reported in capabilities.autoSwap instead).
    if (swap) {
      if (token === swapTokenIn && fromLower === accountLower && toLower === dexLower) continue
      if (token === swapTokenOut && fromLower === dexLower && toLower === accountLower) continue
    }

    const entry = tokenMap.get(token) ?? {
      incoming: 0n,
      outgoing: 0n,
      recipients: new Set<Address>(),
      token: log.address,
    }
    if (fromLower === accountLower) {
      entry.outgoing += log.args.amount
      entry.recipients.add(log.args.to)
      const key = `${token}:${toLower}`
      transferredBySpender.set(key, (transferredBySpender.get(key) ?? 0n) + log.args.amount)
    }
    if (toLower === accountLower) entry.incoming += log.args.amount
    tokenMap.set(token, entry)
  }

  // Treat approvals as outgoing unless the spender already transferred >= approval amount.
  for (const log of approvalLogs) {
    if (log.args.owner.toLowerCase() !== accountLower) continue
    const token = log.address.toLowerCase()

    // Skip swap-related approvals (reported in capabilities.autoSwap instead).
    if (swap && token === swapTokenIn && log.args.spender.toLowerCase() === dexLower) continue

    const spenderKey = `${token}:${log.args.spender.toLowerCase()}`
    const transferred = transferredBySpender.get(spenderKey) ?? 0n
    if (log.args.amount <= transferred) continue

    const entry = tokenMap.get(token) ?? {
      incoming: 0n,
      outgoing: 0n,
      recipients: new Set<Address>(),
      token: log.address,
    }
    entry.outgoing += log.args.amount - transferred
    entry.recipients.add(log.args.spender)
    tokenMap.set(token, entry)
  }

  // Collect unique tokens that need decimals.
  const entries = [...tokenMap.values()].filter((e) => {
    const net = e.outgoing > e.incoming ? e.outgoing - e.incoming : e.incoming - e.outgoing
    return net > 0n
  })
  if (entries.length === 0) return {}

  // Resolve metadata for all tokens in parallel (simulation metadata first, RPC fallback).
  const metadataMap = new Map<string, { decimals: number; symbol: string; name: string }>()
  await Promise.all(
    entries.map(async (entry) => {
      try {
        const metadata = await resolveTokenMetadata(client, {
          token: entry.token,
          tokenMetadata,
          kv,
          tokens,
        })
        metadataMap.set(entry.token.toLowerCase(), metadata)
      } catch {}
    }),
  )

  // Build the diff array for this account.
  const diffs: Capabilities.BalanceDiff[] = []
  for (const entry of entries) {
    const net =
      entry.outgoing > entry.incoming
        ? entry.outgoing - entry.incoming
        : entry.incoming - entry.outgoing

    const direction = entry.outgoing > entry.incoming ? 'outgoing' : 'incoming'
    const meta = metadataMap.get(entry.token.toLowerCase())
    const decimals = meta?.decimals ?? 0
    diffs.push({
      address: entry.token,
      decimals,
      direction,
      formatted: formatUnits(net, decimals),
      name: meta?.name ?? '',
      symbol: meta?.symbol ?? '',
      recipients: [...entry.recipients] as Address[],
      value: Hex.fromNumber(net) as `0x${string}`,
    })
  }

  return { [account]: diffs }
}

// Resolving an event hashes its signature, so resolve these once.
const transferEvent = AbiEvent.fromAbi(Abis.tip20, 'Transfer')
const approvalEvent = AbiEvent.fromAbi(Abis.tip20, 'Approval')

declare namespace buildBalanceDiffs {
  type Options = {
    account: Address
    kv?: Kv.Kv | undefined
    logs: Log[]
    swap?: { tokenIn: Address; tokenOut: Address } | undefined
    tokenMetadata: Record<Address, { name: string; symbol: string; currency: string }>
    /** The token list, whose decimals spare a metadata read. */
    tokens?: readonly Tokenlist.Token[] | undefined
  }
}

async function resolveTokenMetadata(client: Client, options: resolveTokenMetadata.Options) {
  const { token, tokenMetadata, kv } = options
  const meta = tokenMetadata?.[token] ?? tokenMetadata?.[token.toLowerCase() as Address]
  // A simulation names the token and the token list knows its decimals, so there's nothing to read.
  const listed = getListed(options.tokens, token)
  if (listed && meta?.symbol && meta.name)
    return { decimals: listed.decimals, symbol: meta.symbol, name: meta.name }
  // TIP-20 metadata (decimals/symbol/name) is immutable per token, so cache
  // long-term in KV. Skips the multicall RPC on cache hits.
  const fetcher = () => Actions.token.getMetadata(client, { token })
  const fallback = kv
    ? await cached(kv, `tokenMetadata:${client.chain?.id ?? 0}:${token.toLowerCase()}`, fetcher, {
        ttl: 24 * 60 * 60,
      })
    : await fetcher()
  return {
    decimals: fallback.decimals ?? 6,
    symbol: meta?.symbol || fallback.symbol,
    name: meta?.name || fallback.name,
  }
}

declare namespace resolveTokenMetadata {
  type Options = {
    token: Address
    tokenMetadata?: Record<Address, { name: string; symbol: string; currency: string }> | undefined
    kv?: Kv.Kv | undefined
    /** The token list, whose decimals spare a read for a token the simulation named. */
    tokens?: readonly Tokenlist.Token[] | undefined
  }
}

/** Returns `token`'s entry in the token list, if it has one. */
function getListed(tokens: readonly Tokenlist.Token[] | undefined, token: Address) {
  return tokens?.find((listed) => listed.address.toLowerCase() === token.toLowerCase())
}

async function resolveAutoSwapMetadata(client: Client, options: resolveAutoSwapMetadata.Options) {
  const { autoSwap, kv, swap } = options
  if (!autoSwap || !swap) return undefined
  const [inMeta, outMeta] = await Promise.all([
    resolveTokenMetadata(client, { token: swap.tokenIn, kv }).catch(() => undefined),
    resolveTokenMetadata(client, { token: swap.tokenOut, kv }).catch(() => undefined),
  ])
  if (!inMeta || !outMeta) return undefined
  return {
    calls: swap.calls.map((c) => ({ to: c.to, data: c.data })),
    slippage: autoSwap.slippage,
    maxIn: {
      token: swap.tokenIn,
      value: Hex.fromNumber(swap.maxAmountIn) as `0x${string}`,
      formatted: formatUnits(swap.maxAmountIn, inMeta.decimals),
      decimals: inMeta.decimals,
      symbol: inMeta.symbol,
      name: inMeta.name,
    },
    minOut: {
      token: swap.tokenOut,
      value: Hex.fromNumber(swap.amountOut) as `0x${string}`,
      formatted: formatUnits(swap.amountOut, outMeta.decimals),
      decimals: outMeta.decimals,
      symbol: outMeta.symbol,
      name: outMeta.name,
    },
  }
}

declare namespace resolveAutoSwapMetadata {
  type Options = {
    autoSwap?: { slippage: number } | undefined
    kv?: Kv.Kv | undefined
    swap?:
      | {
          calls: readonly { to: Address; data: `0x${string}` }[]
          tokenIn: Address
          tokenOut: Address
          amountOut: bigint
          maxAmountIn: bigint
        }
      | undefined
  }
}

async function computeFee(client: Client, options: computeFee.Options) {
  const { feeToken, gas, kv, maxFeePerGas, tokenMetadata, tokens } = options
  if (!feeToken || !gas || !maxFeePerGas) return undefined

  try {
    const metadata = await resolveTokenMetadata(client, {
      token: feeToken,
      tokenMetadata,
      kv,
      tokens,
    })
    const raw = gas * maxFeePerGas
    const amount = raw / 10n ** BigInt(18 - metadata.decimals)
    return {
      amount: Hex.fromNumber(amount) as `0x${string}`,
      decimals: metadata.decimals,
      formatted: formatUnits(amount, metadata.decimals),
      symbol: metadata.symbol,
    }
  } catch {
    return undefined
  }
}

declare namespace computeFee {
  type Options = {
    feeToken?: Address | undefined
    gas?: bigint | undefined
    kv?: Kv.Kv | undefined
    maxFeePerGas?: bigint | undefined
    tokenMetadata?: Record<Address, { name: string; symbol: string; currency: string }> | undefined
    /** The token list, whose decimals spare a metadata read. */
    tokens?: readonly Tokenlist.Token[] | undefined
  }
}

function buildSwapCalls(
  sourceToken: Address,
  targetToken: Address,
  deficit: bigint,
  maxAmountIn: bigint,
) {
  const approve = Actions.token.approve.call({
    token: sourceToken,
    spender: Addresses.stablecoinDex,
    amount: maxAmountIn,
  })
  const buy = Actions.dex.buy.call({
    tokenIn: sourceToken,
    tokenOut: targetToken,
    amountOut: deficit,
    maxAmountIn,
  })
  return [
    { to: approve.to, data: approve.data, value: 0n },
    { to: buy.to, data: buy.data, value: 0n },
  ] as const
}

/**
 * Merges the original fill request into the result tx. The chain's
 * `eth_fillTransaction` returns only the "filled" gas/nonce/fee fields and
 * omits envelope inputs like `calls`, `chainId`, `validBefore`, `nonceKey`,
 * `keyData`, `keyType`, `feePayer`. Without these the typed Tempo envelope
 * built for sponsorship signing throws `CallsEmptyError` or
 * `Cannot convert undefined to a BigInt` when serializing.
 *
 * Result fields take precedence (they are the chain's authoritative filled
 * values); request fields fill in everything else. Calls are normalized
 * separately so legacy `to`/`data`/`value` requests are also supported.
 */
function mergeCallsFromRequest(
  resultTx: Record<string, unknown>,
  request: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...request, ...resultTx }
  const resultCalls = resultTx.calls
  if (Array.isArray(resultCalls) && resultCalls.length > 0) return merged

  const reqCalls = request.calls
  if (Array.isArray(reqCalls) && reqCalls.length > 0) {
    merged.calls = reqCalls
    return merged
  }

  const { to, data, value } = request
  if (typeof to === 'undefined' && typeof data === 'undefined' && typeof value === 'undefined')
    return merged

  merged.calls = [
    {
      ...(typeof to !== 'undefined' ? { to } : {}),
      ...(typeof data !== 'undefined' ? { data } : {}),
      ...(typeof value !== 'undefined' ? { value } : {}),
    },
  ]
  return merged
}

/** Normalizes external fee-payer relay URLs before forwarding fill payloads. */
function normalizeExternalFeePayerUrl(
  value: string,
  options: normalizeExternalFeePayerUrl.Options = {},
): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new RpcResponse.InvalidParamsError({ message: 'Invalid fee payer URL.' })
  }

  const allowUnsafe = options.allowUnsafe === true
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new RpcResponse.InvalidParamsError({ message: 'Invalid fee payer URL protocol.' })
  if (!allowUnsafe && url.protocol !== 'https:')
    throw new RpcResponse.InvalidParamsError({ message: 'Invalid fee payer URL protocol.' })
  if (!allowUnsafe && isUnsafeHostname(url.hostname))
    throw new RpcResponse.InvalidParamsError({ message: 'Invalid fee payer URL host.' })

  url.username = ''
  url.password = ''
  url.hash = ''
  return url.href
}

declare namespace normalizeExternalFeePayerUrl {
  type Options = {
    /** Whether to allow non-HTTPS or local/private external fee payer URLs. */
    allowUnsafe?: boolean | undefined
  }
}

function isUnsafeHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ipv4 = parseIpv4(host)
  if (ipv4) return isUnsafeIpv4(ipv4)
  if (!host.includes(':')) return false
  const ipv6 = parseIpv6(host)
  if (!ipv6) return true
  return isUnsafeIpv6(ipv6)
}

function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
}

function parseIpv4(value: string): [number, number, number, number] | undefined {
  const parts = value.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part))) return undefined
  const numbers = parts.map((part) => Number(part))
  if (numbers.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return numbers as [number, number, number, number]
}

function isUnsafeIpv4(parts: [number, number, number, number]): boolean {
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a >= 224) return true
  return false
}

function parseIpv6(
  value: string,
): [number, number, number, number, number, number, number, number] | undefined {
  const halves = value.split('::')
  if (halves.length > 2) return undefined

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0
  if (missing < 0) return undefined

  const parts = [...left, ...Array(missing).fill('0'), ...right]
  if (parts.length !== 8) return undefined

  const numbers = parts.map((part) =>
    /^[\da-f]{1,4}$/i.test(part) ? Number.parseInt(part, 16) : NaN,
  )
  if (numbers.some((part) => !Number.isInteger(part) || part < 0 || part > 0xffff)) return undefined
  return numbers as [number, number, number, number, number, number, number, number]
}

function isUnsafeIpv6(parts: [number, number, number, number, number, number, number, number]) {
  const [a] = parts
  if (parts.every((part) => part === 0)) return true
  if (parts.slice(0, 7).every((part) => part === 0) && parts[7] === 1) return true
  if ((a & 0xfe00) === 0xfc00) return true
  if ((a & 0xffc0) === 0xfe80) return true
  if ((a & 0xffc0) === 0xfec0) return true
  if ((a & 0xff00) === 0xff00) return true

  const ipv4 = ipv4FromIpv6(parts)
  if (ipv4) return isUnsafeIpv4(ipv4)
  return false
}

function ipv4FromIpv6(
  parts: [number, number, number, number, number, number, number, number],
): [number, number, number, number] | undefined {
  const mapped = parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff
  const compatible = parts.slice(0, 6).every((part) => part === 0)
  if (!mapped && !compatible) return undefined
  return [parts[6]! >> 8, parts[6]! & 0xff, parts[7]! >> 8, parts[7]! & 0xff]
}

/**
 * Reconstructs a `swap` shape (matching the inner autoSwap branch's return
 * value) from an upstream relay's `capabilities.autoSwap`. Used so a wallet
 * relay forwarding to an external feePayer URL can re-emit autoSwap metadata
 * locally without losing track of the upstream's swap.
 */
function extractSwapFromCapabilities(autoSwap: unknown):
  | {
      calls: readonly { to: Address; data: `0x${string}` }[]
      tokenIn: Address
      tokenOut: Address
      amountOut: bigint
      maxAmountIn: bigint
    }
  | undefined {
  if (!autoSwap || typeof autoSwap !== 'object') return undefined
  const a = autoSwap as {
    calls?: readonly { to: Address; data: `0x${string}` }[]
    maxIn?: { token?: Address; value?: `0x${string}` }
    minOut?: { token?: Address; value?: `0x${string}` }
  }
  if (!a.calls || !a.maxIn?.token || !a.maxIn.value || !a.minOut?.token || !a.minOut.value)
    return undefined
  return {
    calls: a.calls,
    tokenIn: a.maxIn.token,
    tokenOut: a.minOut.token,
    amountOut: BigInt(a.minOut.value),
    maxAmountIn: BigInt(a.maxIn.value),
  }
}
