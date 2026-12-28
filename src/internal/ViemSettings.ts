/**
 * Internal symbol keys shared between `Accounts` and the package's plugins, such as `viem` and
 * `wagmi`, without pulling `plugins/viem` into bundles that do not import it. No entry of the
 * package exports them.
 * @module
 */

/** The key of `accounts.viem` that wires an instance's session and device hooks. */
export const attach = Symbol('viem.attach')

/**
 * The original payment hook, or one of the package that forwards to it, distinct from an app's
 * replacement or wrapper.
 */
export const pay = Symbol('viem.pay')

/** The key of `accounts.viem` that returns the plugin settings. */
export const settings = Symbol('viem.settings')

/** The key of a `viem` plugin that holds the options it was created with. */
export const pluginOptions = Symbol('viem.options')
