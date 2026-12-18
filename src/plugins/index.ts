/**
 * The entry of the built-in plugins, each of which adds a namespace to an instance. Each plugin is
 * a module of its own, so a bundle that removes unused exports holds only the plugins that an app
 * imports. Metro removes none, so its bundle holds each plugin of this entry. A React Native app
 * imports each plugin from its own entry, such as `accounts/plugins/viem`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { email, passkey, viem } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({ plugins: [email(), passkey(), viem({ chain: tempo })] })
 * ```
 * @module
 */
export { backend } from './backend.js'
export { device } from './device.js'
export { dialog } from './dialog.js'
export { dpop } from './dpop.js'
export { email } from './email.js'
export { funding } from './funding.js'
export { local } from './local.js'
export { passkey } from './passkey.js'
export { redirect } from './redirect.js'
export { relay } from './relay.js'
export { siwe } from './siwe.js'
export { tokens } from './tokens.js'
export { viem } from './viem.js'
