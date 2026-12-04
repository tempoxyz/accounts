/**
 * Loads the default `dialog` plugin from a module of its own so static imports of `dialog` from
 * `accounts/plugins` do not share a dynamic namespace object with `DefaultDialog`.
 * @module
 */
import { create as createDialog } from '../plugins/dialog.js'
import type * as PopupWindow from './PopupWindow.js'

/** Creates the default `dialog` plugin instance. */
export function create(takeReserved?: () => PopupWindow.Reserved | undefined) {
  return createDialog({}, takeReserved)
}
