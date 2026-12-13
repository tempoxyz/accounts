/**
 * HTTP rules that the request and its DPoP proof share.
 * @module
 */

/** Fetch normalizes only six methods. All other methods are case-sensitive (RFC 9110 §9.1). */
export function method(value: string) {
  return /^(delete|get|head|options|post|put)$/i.test(value)
    ? value.toUpperCase()
    : value
}
