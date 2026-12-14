/**
 * Reads the polling interval of a device authorization response.
 * @module
 */

/** Returns the seconds between polls. RFC 8628 §3.2 sets a default of 5. */
export function interval(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 5
}
