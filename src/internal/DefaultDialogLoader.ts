/**
 * Loads the default `dialog` plugin from a module of its own so static imports of `dialog` from
 * `accounts/plugins` do not share a dynamic namespace object with `DefaultDialog`.
 * @module
 */
import type { Config } from '../Accounts.js'
import type { Permissions } from '../Permissions.js'
import { create as createDialog, type Handoff } from '../plugins/dialog.js'
import * as Bounds from './Bounds.js'
import type * as Funding from './Funding.js'
import * as Request from './Request.js'

/** Creates the default `dialog` plugin instance. */
export function create(takeHandoff?: () => Handoff | undefined) {
  return createDialog({}, takeHandoff)
}

/** Validates sign-in permissions and funding before replacing an in-flight call. */
export function validateSignIn(
  config: Pick<Config, 'chainId'>,
  options: {
    accessKey?: Permissions | undefined
    funding?: Funding.Funding | undefined
  },
) {
  if (options.accessKey) {
    Request.permissions(config, { accessKey: options.accessKey })
    const refusal = Bounds.refusal(options.accessKey)
    if (refusal) throw refusal
  }
  Request.fundingParameters(options.funding)
}
