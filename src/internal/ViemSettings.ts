/**
 * Internal symbol keys shared between `Accounts` and the `viem` and `wagmi` plugins, without
 * pulling `plugins/viem` into bundles that do not import it.
 * @module
 */

/** The key of `accounts.viem` that wires an instance's session and device hooks. */
export const attach = Symbol('viem.attach')

/** The key of `accounts.viem` that returns the plugin settings. */
export const settings = Symbol('viem.settings')

/** The key of a `viem` plugin that holds the options it was created with. */
export const pluginOptions = Symbol('viem.options')
