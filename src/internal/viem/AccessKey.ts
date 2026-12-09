/**
 * Viem's `accessKey` actions that change an access key, `revoke` and `updateLimit` and their `Sync` forms,
 * for a client whose account signs with the user's cloud wallet through Tempo ID. The chain refuses
 * keychain changes from an access key, so Tempo ID sends each change from the account, and the
 * actions return what Viem's own return. With an `account` in the parameters, such as the account's
 * root key, each action is Viem's own.
 * @module
 */
import type {
  Account,
  Chain,
  Client,
  Hex,
  TransactionReceipt,
  Transport,
} from 'viem'
import { Actions as ViemActions } from 'viem/tempo'
import * as AccountActions from '../../actions/account.js'
import {
  type Config,
  RequestError,
  RevokedError,
  SignedOutError,
} from '../../Accounts.js'

/** A revocation of an access key that the chain holds revoked already, which sends no transaction. */
/**
 * Revokes `accessKey` of the client's account through Tempo ID, as Viem's `accessKey.revoke` does,
 * and returns the transaction's hash. An access key that the chain has not registered yet registers without
 * limits or calls and revokes in the same transaction. Throws {@link RevokedError} for an access key that
 * the chain holds revoked already.
 *
 * @example
 * ```ts
 * const hash = await client.accessKey.revoke({ accessKey: '0x9f10…' })
 * ```
 */
export async function revoke(
  client: Client<Transport, Chain, Account>,
  options: Options<revoke.Parameters>,
): Promise<Hex> {
  const { parameters } = options
  if (parameters.account)
    return await ViemActions.accessKey.revoke(client, parameters as never)
  return (await revoke_remote(client, options)).transactionHash
}

export declare namespace revoke {
  /**
   * Viem's parameters. Without `account`, Tempo ID sends the transaction, so only `accessKey` and
   * `chain` apply.
   */
  type Parameters = ViemActions.accessKey.revoke.Parameters
}

/**
 * {@link revoke}, which resolves with the `KeyRevoked` event's arguments and the receipt, as Viem's
 * `accessKey.revokeSync` does.
 *
 * @example
 * ```ts
 * const { receipt } = await client.accessKey.revokeSync({ accessKey: '0x9f10…' })
 * ```
 */
export async function revokeSync(
  client: Client<Transport, Chain, Account>,
  options: Options<revoke.Parameters>,
): Promise<ViemActions.accessKey.revokeSync.ReturnValue> {
  const { parameters } = options
  if (parameters.account)
    return await ViemActions.accessKey.revokeSync(client, parameters as never)
  // Tempo ID returns the receipt with its response, so no request reads it from the chain.
  const receipt = await revoke_remote(client, options)
  const { args } = ViemActions.accessKey.revoke.extractEvent(receipt.logs)
  return { ...args, receipt } as never
}

/**
 * Sets the amount of `token` that `accessKey` of the client's account can still spend, through
 * Tempo ID, as Viem's `accessKey.updateLimit` does, and returns the transaction's hash. An access key
 * that the chain has not registered yet registers with the new limit.
 *
 * @example
 * ```ts
 * const hash = await client.accessKey.updateLimit({
 *   accessKey: '0x9f10…',
 *   limit: 10_000_000n,
 *   token: '0x20c0…',
 * })
 * ```
 */
export async function updateLimit(
  client: Client<Transport, Chain, Account>,
  options: Options<updateLimit.Parameters>,
): Promise<Hex> {
  const { config, parameters } = options
  if (parameters.account)
    return await ViemActions.accessKey.updateLimit(client, parameters as never)
  return (await updateLimit_remote(client, { config, parameters }))
    .transactionHash
}

export declare namespace updateLimit {
  /**
   * Viem's parameters. Without `account`, Tempo ID sends the transaction, so only `accessKey`,
   * `chain`, `limit`, and `token` apply.
   */
  type Parameters = ViemActions.accessKey.updateLimit.Parameters
}

/**
 * {@link updateLimit}, which resolves with the `SpendingLimitUpdated` event's values and the
 * receipt, as Viem's `accessKey.updateLimitSync` does. For an access key that the change registered,
 * the values are the request's.
 *
 * @example
 * ```ts
 * const { limit, receipt } = await client.accessKey.updateLimitSync({
 *   accessKey: '0x9f10…',
 *   limit: 10_000_000n,
 *   token: '0x20c0…',
 * })
 * ```
 */
export async function updateLimitSync(
  client: Client<Transport, Chain, Account>,
  options: Options<updateLimit.Parameters>,
): Promise<ViemActions.accessKey.updateLimitSync.ReturnValue> {
  const { config, parameters } = options
  if (parameters.account)
    return await ViemActions.accessKey.updateLimitSync(
      client,
      parameters as never,
    )
  const receipt = await updateLimit_remote(client, { config, parameters })
  // An access key that the chain had not registered registers with the limit, which emits
  // `KeyAuthorized` in place of `SpendingLimitUpdated`, so its values are the request's.
  const args = (() => {
    try {
      return ViemActions.accessKey.updateLimit.extractEvent(receipt.logs).args
    } catch {
      return undefined
    }
  })()
  return {
    account: args?.account ?? account(client),
    limit: args?.newLimit ?? parameters.limit,
    publicKey: args?.publicKey ?? address(parameters.accessKey),
    receipt,
    token: args?.token ?? parameters.token,
  }
}

/** The options of each action: the instance's configuration, and Viem's parameters. */
type Options<parameters> = {
  /**
   * Returns the access token of the session that holds the access key, the app's own. With a token,
   * the revocation authenticates with it, so any app revokes its own access key. Absent, or with
   * `undefined`, the revocation needs the session cookie and the `tempo-id:sign` scope.
   */
  accessToken?: (() => Promise<string | undefined>) | undefined
  /** The instance's configuration, which sends the change through Tempo ID. */
  config: Config
  /** Viem's parameters of the action. */
  parameters: parameters
}

/**
 * Revokes the access key through Tempo ID, and returns the receipt that its response holds. Throws
 * {@link RevokedError} for an access key that the chain holds revoked already, also when Tempo ID
 * refuses it with `unknown_key` since it revoked the access key itself, such as at an earlier
 * revocation whose response the app never read. With
 * `options.accessToken`, it sends `POST /v1/access-keys/revoke` with the token, and otherwise
 * `POST /v1/account/access-keys/revoke` with the session cookie.
 */
async function revoke_remote(
  client: Client<Transport, Chain, Account>,
  options: Options<revoke.Parameters>,
): Promise<TransactionReceipt> {
  const { config, parameters } = options
  const accessKey = address(parameters.accessKey)
  const chainId = parameters.chain?.id ?? client.chain.id
  // The lookup after a refusal reads the account that the request named, also when the session
  // signs out or switches accounts while the request runs.
  const owner = account(client)
  const receipt = await AccountActions.revokeAccessKey(config, {
    accessKey,
    accessToken: await options.accessToken?.(),
    account: owner,
    chainId,
  }).catch(async (error: unknown) => {
    // Tempo ID lists no access key that it revoked, so it refuses a second revocation as an unknown
    // access key. Only the chain tells that apart from an access key that Tempo ID never held.
    if (
      !(error instanceof RequestError) ||
      error.reason !== 'unknown_key' ||
      chainId !== client.chain.id
    )
      throw error
    const metadata = await ViemActions.accessKey
      .getMetadata(client, { accessKey, account: owner })
      .catch(() => undefined)
    if (metadata?.isRevoked) throw new RevokedError({ accessKey })
    throw error
  })
  if (!receipt) throw new RevokedError({ accessKey })
  return receipt
}

/**
 * Sets the access key's limit of one token through Tempo ID's `Actions.account.updateAccessKey`, and returns
 * the receipt that its response holds.
 */
async function updateLimit_remote(
  client: Client<Transport, Chain, Account>,
  options: Options<updateLimit.Parameters>,
): Promise<TransactionReceipt> {
  const { config, parameters } = options
  const { limit, token } = parameters
  return await AccountActions.updateAccessKey(config, {
    accessKey: address(parameters.accessKey),
    account: account(client),
    chainId: parameters.chain?.id ?? client.chain.id,
    limits: [{ limit, token }],
  })
}

/** Returns the client's account address. Throws `Accounts.SignedOutError` while signed out. */
function account(client: Client<Transport, Chain, Account>) {
  const { address } = client.account
  if (!address) throw new SignedOutError()
  return address
}

/** Returns the address of `accessKey`, an address or a Viem access key account. */
function address(accessKey: revoke.Parameters['accessKey']) {
  return typeof accessKey === 'string' ? accessKey : accessKey.accessKeyAddress
}
