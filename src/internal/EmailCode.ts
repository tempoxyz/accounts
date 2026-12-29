/**
 * The request of an emailed sign-in code. A page's bundle loads it with the `email` plugin, so
 * the code request fetches no chunk of the sign-in before it starts.
 * @module
 */
import { type Config, RequestError } from '../Accounts.js'
import * as Api from './Api.js'
import * as ClientId from './ClientId.js'

/**
 * Throws `rejected` with status 400 for a third-party client ID, such as an origin. Tempo ID signs in
 * only a first-party app with an emailed code, so a code request would email a code that no sign-in
 * redeems, and a page receives no CORS grant for the refusal, which reads as a request without a
 * response. No entry exports it: `Actions.email.sendCode` and `Actions.email.signIn` call it.
 */
export function firstParty(auth: Config) {
  if (!ClientId.thirdParty(auth.clientId)) return
  throw new RequestError({
    code: 'invalid_request',
    message: (() => {
      // A CLI has no browser window or redirect URI, so it signs in through the device grant.
      if (ClientId.cli(auth.clientId))
        return 'Email sign-in refused: the client ID names a third-party app, which signs in only on an approval page. Sign in with `device.signIn`.'
      // A page without `clientId` uses its origin as the client ID, so the fault is often the
      // missing registration ID, not the flow.
      // A regular expression, since some runtimes, such as React Native, have no `URL.parse`.
      if (/^https?:\/\/[^/?#]+$/.test(auth.clientId))
        return "Email sign-in refused: the client ID is an origin, which names a third-party app. Pass `clientId`, the ID of the app's first-party registration, or sign in with `dialog.signIn` or `redirect.signIn`."
      return 'Email sign-in refused: the client ID names a third-party app, which signs in only on an approval page. Sign in with `dialog.signIn` or `redirect.signIn`.'
    })(),
    reason: 'rejected',
    status: 400,
  })
}

/**
 * Emails the user a sign-in code. The response is the same for every address.
 *
 * @throws {Accounts.RequestError} With `rejected` and status 400, when `clientId` names a third-party
 *   app, such as an origin. The call sends no request. With `server_error` and status 0, when the
 *   request receives no response and body within 25 seconds.
 *
 * @example
 * ```ts
 * import { Actions } from 'accounts/internal'
 *
 * await Actions.email.sendCode(accounts.config, { email: 'user@example.com' })
 * ```
 */
export async function sendCode(
  auth: Config,
  options: sendCode.Options,
): Promise<void> {
  firstParty(auth)
  const offline = Api.answered(auth, {
    message:
      'The code request received no response. Check the connection, and request the code again.',
    timeout: Api.emailTimeout,
  })
  await Api.json(await Api.post(offline, '/v1/auth/code', { json: options }))
}

export declare namespace sendCode {
  type Options = {
    /** The user's email address. */
    email: string
  }
}
