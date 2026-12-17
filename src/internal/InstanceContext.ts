import type * as Plugin from '../Plugin.js'
import type * as Session from '../Session.js'

/** The key of an instance's own context, which a controller over an existing instance reads. */
export const key = Symbol('accounts.context')

/** The account reads of an instance's sessions, which every controller over the instance shares. */
export type Reads = {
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

/** What an instance holds under {@link key}. */
export type Value = {
  /** The context that the instance's plugins receive. */
  context: Plugin.Context
  /** The account reads of the instance's sessions. */
  reads: Reads
  /** Runs after each sign-out of the instance, after the plugins' `afterSignOut` hooks. */
  signOuts: Set<() => void>
}

/** Returns the context that `instance` holds, or `undefined` for an object that no `Accounts.create` returned. */
export function get(instance: object): Value | undefined {
  return (instance as { [key]?: Value })[key]
}
