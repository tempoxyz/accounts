/** Reads the instance's session before a payment. @module */
import * as Accounts from '../../Accounts.js'
import type * as Plugin from '../../Plugin.js'
import * as DefaultStore from '../DefaultStore.js'

/** Loads the session and reports an empty result only if this call started the store read. */
export async function empty(context: Plugin.Context) {
  let started = false
  await context.session.load({
    onRead: () => {
      started = true
    },
  })
  return started && !context.session.get()
}

/** Returns the refusal for a payment without a session. */
export function signedOut(context: Plugin.Context) {
  return new Accounts.SignedOutError({
    stateless: DefaultStore.none(context.config.store),
  })
}
