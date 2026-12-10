/**
 * The members of `whatwg-fetch` that the tests use: the `Request`, `Headers` and `Response` of
 * React Native's fetch, whose `Response` has no body stream. The package ships no types.
 * @module
 */
declare module 'whatwg-fetch' {
  export const Headers: typeof globalThis.Headers
  export const Request: typeof globalThis.Request
  export const Response: typeof globalThis.Response
}
