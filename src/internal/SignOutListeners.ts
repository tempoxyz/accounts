/**
 * The listeners of each instance's sign-outs. A plugin adds one for a wait of its own, also where
 * another plugin builds its actions and runs none of its hooks.
 * @module
 */
import type * as Accounts from '../Accounts.js'

const listeners = new WeakMap<Accounts.Config, Set<() => void>>()

/** Runs `listener` at each sign-out of the instance of `config`. Returns the unsubscribe. */
export function listen(config: Accounts.Config, listener: () => void) {
  const entries = listeners.get(config) ?? new Set()
  listeners.set(config, entries)
  entries.add(listener)
  return () => {
    entries.delete(listener)
  }
}

/** Runs the listeners of the instance of `config`, once its session emptied. */
export function run(config: Accounts.Config) {
  for (const listener of listeners.get(config) ?? []) listener()
}
