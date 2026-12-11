/**
 * Bundle-boundary loader for dialog sheet helpers so static and dynamic callers stay in separate
 * chunks.
 * @module
 */
// Named re-exports keep the dynamic import boundary small without pulling the whole module graph.
export { load, prompt, waiting } from './Sheet.js'
