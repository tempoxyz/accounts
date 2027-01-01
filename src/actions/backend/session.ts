/**
 * Signs a browser in on an app's server with the browser's Tempo ID session, through the session
 * grant. Tempo ID sets the `__Secure-tempo-id-grant` cookie on its parent domain, such as
 * `tempo.xyz`, so a first-party app's server there receives it with each request. The server
 * exchanges it with the app's client authentication for the user's tokens, with no redirect.
 * @module
 */
import type { Config } from '../../Accounts.js'
import * as BackendCookie from '../../internal/BackendCookie.js'
import * as BackendGrant from '../../internal/BackendGrant.js'
import type { ChainId, HasAccessKey, WithAccount } from '../../Permissions.js'

/** The cookie that holds the browser's session grant, on Tempo ID's parent domain. */
export const cookie = BackendCookie.grant

/** The grant type of the session grant. */
const grantType = 'urn:tempo:params:oauth:grant-type:session'

/**
 * Exchanges the browser's session grant for the user's tokens, from the app's server. The
 * exchange creates no Tempo Account. The access key must fit the headless ceiling. An access key for
 * a passkey-owned account throws `webauthn_required`, since no page signs it. An exchange without an
 * access key signs in that user. The app needs backend sign-in, and its server needs the client
 * secret or keys.
 *
 * @throws {Accounts.RequestError} With `invalid_client` and status 0, before any request, when the
 *   instance holds no `clientSecret` or `clientAssertion`. With `invalid_session_grant` for a
 *   grant that does not open, expired, or names an ended session. With `sso_required` for an
 *   `organization` that requires enterprise SSO, and `organization_membership_required` for a user
 *   who is not its member. Both name it in `meta.organization`. Tokens that name no membership of
 *   it, such as from an earlier Tempo ID, also fail with `organization_membership_required`, after
 *   the revocation of their refresh token. Sign the browser in through a redirect then.
 *
 * @example
 * ```ts
 * const grant = getCookie(c, Actions.backend.session.cookie)
 * const authorization = await Actions.backend.session.signIn(auth, { grant })
 * ```
 */
export async function signIn<
  const accessKey extends WithAccount | undefined = undefined,
>(
  auth: Config,
  options: signIn.Options<accessKey>,
): Promise<signIn.ReturnType<ChainId<accessKey>, HasAccessKey<accessKey>>> {
  const { organization, userIp } = options
  return BackendGrant.redeem(auth, {
    accessKey: options.accessKey,
    challenge: options.challenge,
    fields: {
      grant_type: grantType,
      ...(organization === undefined ? {} : { organization }),
      session_grant: options.grant,
      ...(userIp ? { user_ip: userIp } : {}),
    },
    message:
      'The sign-in received no response. Check the connection, and sign in again.',
    organization,
  })
}

export declare namespace signIn {
  type Options<
    accessKey extends WithAccount | undefined = WithAccount | undefined,
  > = {
    /**
     * The access key to request, as `Actions.backend.email.signIn` names it. Without it, the
     * sign-in authorizes no access key.
     */
    accessKey?: accessKey
    /** A message for the account to sign, as `Actions.backend.email.signIn` describes. */
    challenge?: string | undefined
    /** The value of the browser's {@link cookie}. */
    grant: string
    /**
     * The organization ID, `org_` and 24 base62 characters, whose member signs in. Tempo ID checks
     * the membership and the organization's SSO, and the tokens name it as `org_id`, with the
     * user's role as `org_role`. Absent, the sign-in names no organization.
     */
    organization?: string | undefined
    /** The end user's IP address, which rate limits count in place of the server's. */
    userIp?: string | undefined
  }

  /**
   * The authorization, or the tokens, the user, and any challenge's signature for a sign-in without
   * `accessKey`.
   */
  type ReturnType<
    chainId extends number = number,
    hasAccessKey extends boolean = false,
  > = BackendGrant.redeem.ReturnType<chainId, hasAccessKey>
}
