/**
 * Lightweight access key metadata helpers (`defaultAccessKey`, `defaultExpiry`, `expired`, `expiry`,
 * `held`) with no cryptographic or Viem runtime imports, so session startup loads none of them.
 * @module
 */
import type { Permissions } from '../Permissions.js'
import type { AccessKey, Material } from './AccessKey.js'

/**
 * Returns the access key of each sign-in of an instance without `accessKey`, and of a claim without
 * one: 5 OUSD for a day.
 */
export function defaultAccessKey(): Permissions {
  return {
    expiry: defaultExpiry,
    limits: [{ limit: '5', token: 'ousd' }],
  }
}

/** The expiry of a sign-in's access key that names none. */
export const defaultExpiry = '1d' as const

/** Whether the access key's authorization is expired, so a new sign-in must authorize a new access key. */
export function expired(accessKey: AccessKey): boolean {
  const at = expiry(accessKey)
  return at !== undefined && at <= Date.now()
}

/** When the access key expires, in milliseconds, or `undefined` for one that never expires. */
export function expiry(accessKey: AccessKey): number | undefined {
  const { expiry: raw } = accessKey.keyAuthorization
  const seconds = raw != null ? Number(raw) : undefined
  return seconds ? seconds * 1000 : undefined
}

/** Whether the access key holds its material, a key pair or a private key, so it signs here. */
export function held(accessKey: Material | undefined): boolean {
  return Boolean(accessKey?.keyPair || accessKey?.privateKey)
}
