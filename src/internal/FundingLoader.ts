/**
 * Loads funding open action from a module of its own so static imports of
 * funding actions do not share a dynamic namespace object with lazy callers.
 */
export { open } from '../actions/funding.js'
