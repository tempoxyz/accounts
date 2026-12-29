/**
 * Redeems a grant of backend sign-in at `/oauth2/token`, such as the email code grant or the
 * session grant, with the app's client authentication. Requests the access key or the challenge's
 * signature that the caller names, and returns the authorization or the tokens.
 * @module
 */
import { Base64 } from 'ox'
import { type Config, RequestError } from '../Accounts.js'
import type { ChainId, HasAccessKey, WithAccount } from '../Permissions.js'
import * as AccessKey from './AccessKey.js'
import * as Api from './Api.js'
import * as ApiAccount from './ApiAccount.js'
import type { Authorization } from './Authorization.js'
import * as Headless from './Headless.js'
import { keyAuthorization } from './Request.js'
import * as User from './User.js'

/** Returns `auth`, and throws `invalid_client` without a client secret or assertion. */
export function authenticated(auth: Config) {
  if (auth.clientAssertion || auth.clientSecret) return auth
  throw new RequestError({
    code: 'invalid_client',
    message:
      "Missing client authentication: backend sign-in authenticates with the app's secret or a client assertion. Create the instance with `clientSecret` or `clientAssertion` on the app's backend.",
    reason: 'invalid_client',
    status: 0,
  })
}

/**
 * Sends the grant's `fields` to `/oauth2/token`, with any access key and challenge, and returns the
 * authorization, or the tokens and the user without `accessKey`.
 * @throws {Accounts.RequestError} With `invalid_client` and status 0, before any request, when the
 *   instance holds no `clientSecret` or `clientAssertion`. With `server_error` and status 0, and
 *   `message`, for a request without a response. With `access_denied` and the reason
 *   `organization_membership_required`, after the revocation of the refresh token, for tokens that
 *   name no membership of `organization`.
 */
export async function redeem<
  const accessKey extends WithAccount | undefined = undefined,
>(
  instance: Config,
  options: redeem.Options<accessKey>,
): Promise<redeem.ReturnType<ChainId<accessKey>, HasAccessKey<accessKey>>> {
  // Validation and cleanup belong to the configuration that sent the grant.
  const auth = Api.grantConfig(instance)
  const { accessKey, challenge, fields, message, organization, timeout } =
    options
  authenticated(auth)
  const resolved = accessKey ? await AccessKey.resolve(accessKey) : undefined
  const offline = Api.answered(auth, { message, timeout })
  const body = await Api.token(offline, {
    // A challenge without an access key names the instance's chain, whose view of the account signs it.
    ...(challenge !== undefined && !resolved
      ? { chain_id: String(auth.chainId) }
      : {}),
    ...(challenge === undefined ? {} : { challenge }),
    ...fields,
    ...(resolved && accessKey
      ? {
          key_authorization: Base64.fromString(
            JSON.stringify(
              keyAuthorization(auth, {
                accessKey: { ...accessKey, account: resolved.signer },
              }),
            ),
            { pad: false, url: true },
          ),
        }
      : {}),
    scope: auth.scope,
  })
  return Headless.revoking(auth, {
    body: { tokens: body },
    fn: () => {
      const tokens = Api.tokens(body)
      // `accessKey` decides both the type and the runtime value of the result.
      if (!resolved) {
        const user = Api.user(tokens, {
          clientId: auth.clientId,
          issuer: Api.issuer(auth),
        })
        User.assertOrganization(user, organization)
        return {
          ...tokens,
          ...Api.challengeSignature(body, {
            challenged: challenge !== undefined,
          }),
          user,
        } as redeem.ReturnType<ChainId<accessKey>, HasAccessKey<accessKey>>
      }
      const authorization = ApiAccount.authorization<ChainId<accessKey>>(
        {
          account: body.account,
          ...(body.challenge_signature
            ? { challenge_signature: body.challenge_signature }
            : {}),
          key_authorization: body.key_authorization,
          tokens,
        },
        {
          ...resolved,
          challenged: challenge !== undefined,
          clientId: auth.clientId,
          issuer: Api.issuer(auth),
        },
      )
      User.assertOrganization(authorization.user, organization)
      return authorization as redeem.ReturnType<
        ChainId<accessKey>,
        HasAccessKey<accessKey>
      >
    },
  })
}

export declare namespace redeem {
  type Options<
    accessKey extends WithAccount | undefined = WithAccount | undefined,
  > = {
    /** The access key to request. Without it, the grant authorizes no access key. */
    accessKey?: accessKey | undefined
    /** A message for the account to sign, as `Actions.backend.email.signIn` describes. */
    challenge?: string | undefined
    /** The grant's own form fields, with its `grant_type`. */
    fields: Record<string, string>
    /** The message of the refusal for a request without a response. */
    message: string
    /**
     * The organization that the tokens must name. Absent, the tokens may name any organization, or
     * none.
     */
    organization?: string | undefined
    /** Milliseconds that the request waits for its response and body. Absent, it has no deadline. */
    timeout?: number | undefined
  }

  /**
   * The authorization, or the tokens, the user, and any challenge's signature for a grant without
   * `accessKey`.
   */
  type ReturnType<
    chainId extends number = number,
    hasAccessKey extends boolean = false,
  > = hasAccessKey extends false ? Api.WithoutAccessKey : Authorization<chainId>
}
