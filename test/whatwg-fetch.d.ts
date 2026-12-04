/**
 * The member of `whatwg-fetch` that the tests use: the `Response` of React Native's fetch, which
 * has no body stream. The package ships no types.
 * @module
 */
declare module 'whatwg-fetch' {
  export const Response: typeof globalThis.Response
}
