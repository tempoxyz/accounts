/**
 * The bounds that each page of Tempo ID requires of an access key: limits, scopes, and an expiry.
 * @module
 */
import { RequestError } from '../Accounts.js'
import type { Permissions } from '../Permissions.js'

/**
 * Returns the refusal of an access key without bounds, or `undefined` for one with bounds. Each page
 * of Tempo ID refuses such an access key: in the dialog's frame, in a popup, and after a redirect.
 * No page returns the `reason` to the app. The refusal has status 0 and the `reason`
 * `missing_permissions` without `limits`, or with `scopes: 'any'`, and `invalid_expiry` for an access
 * key that never expires. Only a headless sign-in of an app with `tempo-id:sign` may request one.
 */
export function refusal(
  accessKey: Pick<Permissions, 'expiry' | 'limits' | 'scopes'>,
): RequestError | undefined {
  // Untyped code can pass `null` limits, which the request leaves out as absent ones.
  // Absent scopes fill from the limits, so only `'any'`, or absent limits, leaves the scopes out.
  const missing = [
    ...(accessKey.limits == null ? (['limits'] as const) : []),
    ...(accessKey.limits == null || accessKey.scopes === 'any'
      ? (['scopes'] as const)
      : []),
  ]
  if (missing[0])
    return new RequestError({
      code: 'invalid_authorization_details',
      field: `accessKey.${missing[0]}`,
      message: `Missing ${missing.map((field) => `\`${field}\``).join(' and ')}: an access key that spends any amount or makes any call needs a headless sign-in. Name \`limits\`, and leave out \`scopes\` to fill them from \`limits\`.`,
      reason: 'missing_permissions',
      status: 0,
    })
  if (accessKey.expiry === false || accessKey.expiry === 0)
    return new RequestError({
      code: 'invalid_authorization_details',
      field: 'accessKey.expiry',
      message:
        "Invalid `expiry`: an access key that never expires needs a headless sign-in. Use a duration, such as `'1d'`, or a future Unix time in seconds.",
      reason: 'invalid_expiry',
      status: 0,
    })
  return undefined
}
