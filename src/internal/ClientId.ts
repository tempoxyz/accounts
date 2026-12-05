/**
 * The rules of a client ID that the instance reads without a request. The module imports nothing,
 * so an entry such as `accounts/react` loads it before a React Native app installs its
 * `crypto` polyfill, and loads no hashing module.
 * @module
 */

/**
 * Returns whether `clientId` names a CLI without a registration: `cli:` and the CLI's name. Such a
 * client signs in only with the device grant, so it is a program of one user.
 */
export function cli(clientId: string) {
  return clientId.startsWith('cli:')
}

/**
 * Returns the message of the refusal of a headless authorization for the third-party `clientId`,
 * which names the sign-in that the client uses in its place.
 */
export function refusal(clientId: string) {
  // A CLI has no browser window or redirect URI, so it signs in through the device grant.
  return `Headless authorization refused: the client ID names a third-party app, which signs in only on an approval page. Sign in with ${cli(clientId) ? '`device.signIn`' : '`dialog.signIn` or `redirect.signIn`'}.`
}

/**
 * Returns whether `clientId` names a third-party app, which Tempo ID grants no first-party route:
 * an origin, a metadata document's URL, a registrar's `app_` ID, or a CLI's `cli:` name.
 */
export function thirdParty(clientId: string) {
  return /^(https?:\/\/|app_|cli:)/.test(clientId)
}
