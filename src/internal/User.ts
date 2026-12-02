/**
 * The signed-in user, and the organization that the sign-in named.
 * @module
 */
/** The signed-in user. */
export type User = {
  /** The user's verified email address. */
  email: string
  /** The `sub` of every token, such as `user_…`. */
  id: string
  /**
   * The organization that the sign-in named as `organization`, and the user's role in it, from the
   * ID token's `org_id` and `org_role`. Absent for a sign-in that named no organization.
   */
  organization?: Organization | undefined
}

/** An organization that a sign-in named, and the user's role in it. */
export type Organization = {
  /** The organization's ID, `org_` and 24 base62 characters, from `org_id`. */
  id: string
  /** The user's role in the organization, from `org_role`. */
  role: 'admin' | 'member' | 'owner'
}

/** The roles of a member of an organization, as `org_role` names them. */
const roles = ['admin', 'member', 'owner'] as const

/**
 * Instantiates a {@link User}.
 *
 * @example
 * ```ts
 * const user = User.from({ email: claims.email, id: claims.sub })
 * ```
 */
export function from(value: User): User {
  return value
}

/**
 * Returns the organization of a token's claims, from `org_id` and `org_role`. Returns `undefined`
 * for claims without a string `org_id` or a known `org_role`, such as those of a sign-in that
 * named no organization.
 *
 * @example
 * ```ts
 * const organization = User.organization({ org_id: 'org_…', org_role: 'admin' })
 * // { id: 'org_…', role: 'admin' }
 * ```
 */
export function organization(
  claims: Readonly<Record<string, unknown>>,
): Organization | undefined {
  const { org_id: id, org_role: role } = claims
  if (typeof id !== 'string') return undefined
  if (!roles.some((entry) => entry === role)) return undefined
  return { id, role: role as Organization['role'] }
}
