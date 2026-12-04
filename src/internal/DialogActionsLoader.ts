/**
 * Loads dialog actions from a module of its own so static imports of
 * dialog actions do not share a dynamic namespace object with lazy callers.
 */
export { signIn } from '../actions/dialog.js'
