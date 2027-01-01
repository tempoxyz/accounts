/**
 * The session that pays an MPP request across retries.
 * @module
 */
import { Address } from 'ox'
import * as Session from '../../Session.js'
import * as Api from '../Api.js'

/**
 * Returns whether the same user still pays from the original Tempo Account on the original chain.
 * A retry can renew the access key, but it cannot pay with a parked access key.
 *
 * @example
 * ```ts
 * if (!Payer.active(current, started)) throw new Accounts.SignedOutError()
 * ```
 */
export function active(current: Session.Any | undefined, started: Session.Any) {
  if (!Session.same(current, started)) return false
  const first = started.accessKey
  const next = current.accessKey
  if (!first || !next) return false
  return (
    Number(next.chainId) === Number(first.chainId) &&
    Address.isEqual(next.account, first.account)
  )
}

/**
 * Returns whether the tokens of `current` belong to the user and the resource of `started`, so a
 * request that started with `started` can send them. A refresh keeps both.
 *
 * @example
 * ```ts
 * if (!Payer.identifies(current, started)) throw new Accounts.SignedOutError()
 * ```
 */
export function identifies(
  current: Session.Any | undefined,
  started: Session.Any,
): current is Session.Any {
  if (!Session.same(current, started)) return false
  // Only a session of Tempo ID holds tokens.
  if (!Session.tempoId(current) || !Session.tempoId(started)) return true
  return (
    current.accessToken === started.accessToken ||
    Api.sameAudience(started.accessToken, { other: current.accessToken })
  )
}
