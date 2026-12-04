/**
 * What an app's access key may do, and its resolution into the key authorization that a sign-in
 * requests, with the fee allowance of an access key whose limits cannot pay its network fees.
 * @module
 */
import { KeyAuthorization } from 'ox/tempo'
import type { AccessKey } from './internal/AccessKey.js'
import type { Permissions } from './internal/Permissions.js'

export * from './internal/Permissions.js'

/**
 * Returns what an access key's signed authorization permits: its chain, its limits in base units,
 * and its scopes, without its expiry. A limit without a period holds no `period`. An authorization
 * without scopes makes any call, so its `scopes` are `'any'`. A renewal of an expired access key
 * requests them again, so the new access key does what the old one did.
 *
 * @example
 * ```ts
 * import { Permissions } from 'accounts'
 *
 * const { session } = accounts.useSession()
 * const { limits } = Permissions.fromAccessKey(session.accessKey)
 * ```
 */
export function fromAccessKey(
  accessKey: Pick<AccessKey, 'keyAuthorization'>,
): Permissions {
  const authorization = KeyAuthorization.fromRpc(accessKey.keyAuthorization)
  return {
    chainId: Number(authorization.chainId),
    limits: authorization.limits?.map((entry) => ({
      limit: entry.limit,
      period: entry.period || undefined,
      token: entry.token,
    })),
    scopes: authorization.scopes ?? 'any',
  }
}
