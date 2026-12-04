/**
 * Bundle-boundary loader for funding open so static and dynamic callers stay in separate chunks.
 * @module
 */
// Named re-export keeps the dynamic import boundary small without pulling the whole module graph.
export { open } from '../actions/funding.js'
