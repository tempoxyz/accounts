/**
 * Bundle-boundary loader for dialog sign-in so static and dynamic callers stay in separate chunks.
 * @module
 */
// Named re-export keeps the dynamic import boundary small without pulling the whole module graph.
export { signIn } from '../actions/dialog.js'
