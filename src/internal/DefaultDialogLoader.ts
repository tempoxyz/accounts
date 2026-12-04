/**
 * Loads the default `dialog` plugin from a module of its own so static imports of `dialog` from
 * `accounts/plugins` do not share a dynamic namespace object with `DefaultDialog`.
 * @module
 */
import type { Config } from '../Accounts.js'
import type { Permissions } from '../Permissions.js'
import { create as createDialog } from '../plugins/dialog.js'
import type * as Funding from './Funding.js'
import type * as PopupWindow from './PopupWindow.js'
import * as Request from './Request.js'

/** Creates the default `dialog` plugin instance. */
export function create(takeReserved?: () => PopupWindow.Reserved | undefined) {
  return createDialog({}, takeReserved)
}

/** Validates sign-in permissions and funding before replacing an in-flight call. */
export function validateSignIn(
  config: Pick<Config, 'chainId'>,
  options: {
    accessKey?: Permissions | undefined
    funding?: Funding.Funding | undefined
  },
) {
  if (options.accessKey)
    Request.permissions(config, { accessKey: options.accessKey })
  Request.fundingParameters(options.funding)
}
