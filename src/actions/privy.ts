/**
 * Signs the user in with a Privy identity token, through the token exchange of `/oauth2/token`.
 * @module
 */
import type { Config } from '../Accounts.js'
import * as Api from '../internal/Api.js'
import * as ApiAccount from '../internal/ApiAccount.js'
import type { TempoAccount } from '../internal/TempoAccount.js'
import type { Tokens } from '../internal/Tokens.js'
import type { User } from '../internal/User.js'

/**
 * Exchanges the user's Privy identity token for the user's tokens, through the token exchange
 * ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693)) at `/oauth2/token`. Tempo ID verifies the
 * token against the app's Privy app, and signs in the user of its verified email, or creates the
 * user. If the token names the user's Privy embedded wallet, Tempo ID links its address, and
 * `account` is the wallet's Tempo Account. Tempo ID receives no credential of the wallet, so only
 * the app signs for that account. Only a first-party app that Tempo registered with a Privy app
 * exchanges a token.
 *
 * @throws {Accounts.RequestError} With `server_error` and status 0, when the exchange receives no
 *   response, such as offline. Exchange the token again.
 * @throws {Accounts.RequestError} When Tempo ID refuses the exchange, with one of these `reason`
 *   values, which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
 *   - `subject_token_invalid`: The identity token does not verify for the app, such as an expired
 *     token, or it names a guest or no email. Request a new identity token from Privy.
 *   - `token_exchange_not_permitted`: The app has no Privy app.
 *   - `upstream_unavailable`: Privy's keys did not load. Retry later.
 *   - `wallet_linked`: Another user holds the wallet or linked it first, another app linked it, or
 *     the user holds another wallet in the realm.
 *
 * @example
 * ```ts
 * const { identityToken } = useIdentityToken()
 * const { account, user } = await Actions.privy.signIn(auth, { identityToken })
 * ```
 */
export async function signIn(
  auth: Config,
  options: signIn.Options,
): Promise<signIn.ReturnType> {
  // A request without a response, such as offline, throws `server_error` with status 0.
  const offline = Api.answered(auth, {
    message:
      'The token exchange received no response. Check the connection, and exchange the token again.',
  })
  const body = await Api.token(offline, {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    scope: auth.scope,
    subject_token: options.identityToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
  })
  const tokens = Api.tokens(body)
  // An account that the client cannot rebuild stays out, so the sign-in still sets its session, as
  // every other sign-in does. The linked wallet signs as an EOA, so it needs no `getFn`.
  const account = (() => {
    const [linked] = body.tempo ?? []
    if (!linked) return undefined
    try {
      return ApiAccount.tempoAccount(linked)
    } catch {
      return undefined
    }
  })()
  return {
    ...tokens,
    ...(account ? { account } : {}),
    user: Api.user(tokens),
  }
}

export declare namespace signIn {
  type Options = {
    /** The user's Privy identity token, such as from Privy's `useIdentityToken`. */
    identityToken: string
  }

  type ReturnType = Tokens & {
    /** The Tempo Account of the user's linked Privy embedded wallet. Absent without one. */
    account?: TempoAccount | undefined
    /** The signed-in user, from the ID token. */
    user: User
  }
}
