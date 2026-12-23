/**
 * The plugin of sign-in with a Privy identity token, for an app that holds its users' Privy
 * embedded wallets.
 * @module
 */
import * as Accounts from '../Accounts.js'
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
         * With `wallet`, the session also holds an access key that the wallet signs: `accessKey`,
         * else the instance's. Without `wallet`, the sign-in requests no access key.
         *
         * @throws {TypeError} Before any request, for `accessKey` without `wallet`.
         * @throws {Accounts.RequestError} The refusals of `Actions.privy.signIn`. The session stays.
         * @throws {Accounts.SupersededError} When another sign-in or a sign-out completed while
         *   this sign-in was pending. A sign-out before the exchange's request sends no request.
         *
         * @example
         * ```ts
         * const session = await accounts.privy.signIn({ identityToken })
         *
         * // With an access key that the embedded wallet signs.
         * const keyed = await accounts.privy.signIn({ accessKey, identityToken, wallet })
         *
         * // With the wallet added as an owner of the user's passkey account.
         * await accounts.privy.signIn({ account: passkeyAccount, identityToken, wallet })
         * ```
         */
        async signIn(
          parameters: privy.signIn.Parameters,
        ): Promise<privy.signIn.ReturnType> {
          // Only a sign-in with `wallet` requests an access key, since only the wallet signs one.
          // Both checks throw before the change starts.
          if (!parameters.wallet && parameters.accessKey)
            throw new TypeError(
              'Missing `wallet`: the embedded wallet signs the access key as its own account. Pass `wallet` with `address` and `sign`, or remove `accessKey`.',
            )
          const accessKey = parameters.wallet
            ? SignIn.accessKey(context, parameters.accessKey, {
                account: config.account !== false,
              })
            : undefined
          // The change starts at the call, so a sign-out after it overtakes it.
          const loading = context.chain.load().catch(() => undefined)
          const change = context.session.change({ loading })
          // The exchange runs on the chain that the change starts on, which the commit compares with
          // the instance's. Both handlers of `loading` run with no other job between them.
          const chain = loading.then(() => config.chainId)
          // The actions' chunk loads beside the store reads, since it needs neither.
          const [held, chainId, PrivyActions] = await Promise.all([
            context.session.load().catch(() => undefined),
            chain,
            import('../actions/privy.js'),
          ])
          // A sign-out during the loads overtakes the sign-in, so the identity token goes nowhere.
          if (change.overtaken()) {
            change.release()
            throw new Accounts.SupersededError()
          }
          const result = await PrivyActions.signIn(config, {
            ...(accessKey ? { accessKey } : {}),
            ...(parameters.account ? { account: parameters.account } : {}),
            chainId,
            ...(parameters.getFn ? { getFn: parameters.getFn } : {}),
            identityToken: parameters.identityToken,
            ...(parameters.skipUpgrade ? { skipUpgrade: true } : {}),
            ...(parameters.wallet ? { wallet: parameters.wallet } : {}),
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
          const authorized = InternalSession.machines.authorized(signedIn, {
            failed: !reloaded,
            held,
            latest: reloaded?.latest,
          })
          // An account without an access key is the exchange's chain's. After a switch to another
          // chain, the commit drops it, so the result drops it too.
          const session = (() => {
            if (!authorized.account || config.chainId === chainId)
              return authorized
            if (authorized.accessKey || authorized.accessKeys?.length)
              return authorized
            const { account: _, ...rest } = authorized
            return rest
          })()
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
    // The exchange runs on the chain that the sign-in starts on, so the plugin takes no `chainId`.
    type Parameters = Omit<
      PrivyActions.signIn.Options,
      'accessKey' | 'chainId'
    > & {
      /**
       * What the access key may do, a function that returns it, or `false` for none. Absent, the
       * instance's `accessKey` applies. Needs `wallet`.
       */
      accessKey?: SignIn.AccessKeyOption
    }

    /** The session, with the linked wallet's Tempo Account as `account`, if any. */
    type ReturnType = Session.Session & {
      /** The Tempo Account of the user's linked Privy embedded wallet. */
      account?: TempoAccount.TempoAccount | undefined
    }
  }
}
