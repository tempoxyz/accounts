/**
 * The plugin of sign-in with a Privy identity token, for an app that holds its users' Privy
 * embedded wallets.
 * @module
 */
import type * as PrivyActions from '../actions/privy.js'
import * as InternalSession from '../internal/Session.js'
import * as SignIn from '../internal/SignIn.js'
import type * as TempoAccount from '../internal/TempoAccount.js'
import * as Plugin from '../Plugin.js'
import type * as Session from '../Session.js'

/**
 * Returns the plugin of sign-in with a Privy identity token, which adds `privy.signIn`. The app
 * signs the user in with Privy, then exchanges the user's identity token at Tempo ID, as
 * `Actions.privy.signIn` does. The call sets the instance's session, with the Tempo Account of the
 * user's Privy embedded wallet. Tempo ID links only the wallet's address, so it never signs for the
 * account: the app signs with the wallet itself. Only a first-party app that Tempo registered with
 * a Privy app signs in this way. See
 * [Linked wallets](https://github.com/tempoxyz/id/blob/main/docs/linked-wallets.md).
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { privy } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({ clientId: 'tempo-cash', plugins: [privy()] })
 *
 * const { identityToken } = useIdentityToken()
 * const session = await accounts.privy.signIn({ identityToken })
 * ```
 */
export function privy() {
  return Plugin.from({
    actions: (context) => {
      const { config } = context
      return {
        /**
         * Exchanges the user's Privy identity token for a Tempo ID session, and sets it. The
         * session's account is the Tempo Account of the user's Privy embedded wallet, if the token
         * names one. On an instance with `account: false`, the session holds no account, though
         * Tempo ID still links the wallet.
         *
         * @throws {Accounts.RequestError} The refusals of `Actions.privy.signIn`. The session stays.
         *
         * @example
         * ```ts
         * const session = await accounts.privy.signIn({ identityToken })
         * ```
         */
        async signIn(
          parameters: privy.signIn.Parameters,
        ): Promise<privy.signIn.ReturnType> {
          // The change starts at the call, so a sign-out after it overtakes it.
          const loading = context.chain.load().catch(() => undefined)
          const change = context.session.change({ loading })
          const [held] = await Promise.all([
            context.session.load().catch(() => undefined),
            loading,
          ])
          const PrivyActions = await import('../actions/privy.js')
          const result = await PrivyActions.signIn(config, {
            identityToken: parameters.identityToken,
          }).catch(change.fail)
          // An instance without accounts keeps none, as every other sign-in, though Tempo ID linked it.
          const signedIn = SignIn.toSession(
            config.account === false
              ? { ...result, account: undefined }
              : result,
          )
          // The same user's unlink during the exchange keeps its count, and drops the account that
          // the response lists, as an authorization's commit does.
          const reloaded = change.overtaken()
            ? { latest: undefined }
            : await context.session.reload().then(
                (latest) => ({ latest }),
                () => undefined,
              )
          // A failed read cannot rule out an unlink, so the session keeps no account. A later read of
          // the account restores it.
          const session = reloaded
            ? InternalSession.machines.authorized(signedIn, {
                held,
                latest: reloaded.latest,
              })
            : SignIn.toSession({ ...result, account: undefined })
          await change.commit(session)
          return session
        },
      }
    },
    id: 'privy',
  })
}

export declare namespace privy {
  namespace signIn {
    type Parameters = PrivyActions.signIn.Options

    /** The session, with the linked wallet's Tempo Account as `account`, if any. */
    type ReturnType = Session.Session & {
      /** The Tempo Account of the user's linked Privy embedded wallet. */
      account?: TempoAccount.TempoAccount | undefined
    }
  }
}
