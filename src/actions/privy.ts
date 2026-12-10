/**
 * Signs the user in with a Privy identity token, through the token exchange of `/oauth2/token`.
 * @module
 */
import { Base64, type Hex } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import type { Config } from '../Accounts.js'
import type { WithAccount } from '../Permissions.js'
import * as AccessKey from '../internal/AccessKey.js'
import * as AccessKeyMeta from '../internal/AccessKeyMeta.js'
import * as Api from '../internal/Api.js'
import * as ApiAccount from '../internal/ApiAccount.js'
import type { Authorization } from '../internal/Authorization.js'
import * as Headless from '../internal/Headless.js'
import { keyAuthorization } from '../internal/Request.js'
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
 * With `accessKey`, `wallet` signs the access key's digest on the device, as the wallet's own
 * account, and the exchange returns the authorized access key as `accessKey` and `signer`. Tempo ID
 * only attaches the wallet's signature, within the headless ceiling.
 *
 * @throws {TypeError} Before any request, for `accessKey` without a `wallet` that has `sign`.
 * @throws {Accounts.RequestError} With `server_error` and status 0, when the exchange receives no
 *   response, such as offline. Exchange the token again.
 * @throws {Accounts.RequestError} When Tempo ID refuses the exchange, with one of these `reason`
 *   values, which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
 *   - `subject_token_invalid`: The identity token does not verify for the app, such as an expired
 *     token, or it names a guest or no email. Request a new identity token from Privy.
 *   - `token_exchange_not_permitted`: The app has no Privy app.
 *   - `upstream_unavailable`: Privy's keys did not load. Retry later.
 *   - `invalid_field`: The wallet's signature recovers to another address than the identity
 *     token's wallet, or the token names no embedded wallet.
 *   - `rejected`: The wallet links to no account of the user, such as one that another user
 *     holds. Sign in without `accessKey`.
 *   - A refusal of the headless ceiling, such as `expiry_exceeds_maximum`, for `accessKey`.
 *
 * @example
 * ```ts
 * const { identityToken } = useIdentityToken()
 * const { account, user } = await Actions.privy.signIn(auth, { identityToken })
 *
 * // With an access key that the embedded wallet signs.
 * const { signer } = await Actions.privy.signIn(auth, {
 *   accessKey: { expiry: '7d', limits: [{ limit: 100_000_000n, token }] },
 *   identityToken,
 *   wallet,
 * })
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
  const { accessKey, wallet } = options
  const sign = wallet?.sign
  if (accessKey && (!wallet || !sign))
    throw new TypeError(
      'Missing `wallet`: the embedded wallet signs the access key as its own account. Pass `wallet` with `address` and `sign`, or remove `accessKey`.',
    )
  const resolved = accessKey ? await AccessKey.resolve(accessKey) : undefined
  // The wallet's signature binds the expiry, so the request names one, and Tempo ID fills none.
  const request =
    resolved && accessKey && wallet
      ? keyAuthorization(auth, {
          accessKey: {
            ...accessKey,
            account: resolved.signer,
            expiry: accessKey.expiry ?? AccessKeyMeta.defaultExpiry,
          },
          account: wallet.address,
        })
      : undefined
  const signature =
    request && sign
      ? await sign({
          hash: KeyAuthorization.getSignPayload(
            KeyAuthorization.from({
              address: request.address,
              chainId: BigInt(request.chainId),
              expiry: request.expiry,
              limits: request.limits?.map((entry) => ({
                limit: BigInt(entry.limit),
                ...(entry.period ? { period: entry.period } : {}),
                token: entry.token,
              })),
              scopes: request.scopes,
              type: request.keyType,
              ...(request.witness ? { witness: request.witness } : {}),
            } as never),
          ),
        })
      : undefined
  const body = await Api.token(offline, {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    ...(request && signature
      ? {
          key_authorization: Base64.fromString(JSON.stringify(request), {
            pad: false,
            url: true,
          }),
          key_authorization_signature: signature,
        }
      : {}),
    scope: auth.scope,
    subject_token: options.identityToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
  })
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
  // A refused response's refresh token is revoked, since no session holds it. The raw response
  // names it, also when the tokens do not parse.
  return await Headless.revoking(auth, {
    body: { tokens: body as Api.Headless['tokens'] },
    fn: (): signIn.ReturnType => {
      const tokens = Api.tokens(body)
      if (resolved)
        return {
          ...ApiAccount.authorization(
            {
              account: body.account,
              key_authorization: body.key_authorization,
              tokens,
            },
            resolved,
          ),
          ...(account ? { account } : {}),
        }
      return {
        ...tokens,
        ...(account ? { account } : {}),
        user: Api.user(tokens),
      }
    },
  })
}

export declare namespace signIn {
  type Options = {
    /**
     * What the app's access key may do, which `wallet` signs as its own account. Its expiry
     * defaults to one day. Absent, the exchange authorizes no access key.
     */
    accessKey?: WithAccount | undefined
    /** The user's Privy identity token, such as from Privy's `useIdentityToken`. */
    identityToken: string
    /** The user's embedded wallet, which signs the access key's digest. Needed with `accessKey`. */
    wallet?: Wallet | undefined
  }

  /**
   * The user's embedded wallet, such as a Viem account with `sign`. `sign` returns the wallet's raw
   * secp256k1 signature of `hash`, as Privy's `secp256k1_sign` returns it.
   */
  type Wallet = {
    /** The wallet's address, which the identity token names. */
    address: `0x${string}`
    /** Signs `hash` with the wallet's key, without a message prefix. */
    sign?: ((parameters: { hash: Hex.Hex }) => Promise<Hex.Hex>) | undefined
  }

  type ReturnType = Tokens &
    Partial<Pick<Authorization, 'accessKey' | 'signer'>> & {
      /** The Tempo Account of the user's linked Privy embedded wallet. Absent without one. */
      account?: TempoAccount | undefined
      /** The signed-in user, from the ID token. */
      user: User
    }
}
