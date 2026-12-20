/**
 * Checks the fields of a device code response.
 * @module
 */
import { RequestError } from '../Accounts.js'

/**
 * Throws for a device response without a positive lifetime or any of the required strings.
 * RFC 8628 §3.2 makes the complete verification URI optional.
 */
export function check(code: unknown, options: check.Options) {
  const value = (
    code !== null && typeof code === 'object' ? code : {}
  ) as Record<string, unknown>
  const missing = options.fields.filter(
    (field) => typeof value[field] !== 'string' || value[field] === '',
  )
  if (
    typeof value.expires_in !== 'number' ||
    !Number.isFinite(value.expires_in) ||
    value.expires_in <= 0
  )
    missing.push('expires_in')
  if (missing.length === 0) return
  throw new RequestError({
    code: 'server_error',
    message: `Invalid response: the code response holds no ${missing.map((field) => `\`${field}\``).join(', ')}. Check the instance's \`url\`, then retry the request.`,
    status: options.status,
  })
}

export declare namespace check {
  type Options = {
    /** The string fields the operation requires. */
    fields: readonly string[]
    /** The status of the code response. */
    status: number
  }
}
