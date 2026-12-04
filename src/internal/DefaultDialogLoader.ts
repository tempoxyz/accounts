/**
 * Loads the default `dialog` plugin from a module of its own so static imports of `dialog` from
 * `accounts/plugins` do not share a dynamic namespace object with `DefaultDialog`.
 * @module
 */
import { dialog } from '../plugins/dialog.js'

/** Creates the default `dialog` plugin instance. */
export function create() {
  return dialog()
}
