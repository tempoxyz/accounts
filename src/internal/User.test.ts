/**
 * Tests the organization of a token's claims and the refusal of tokens of another organization, or
 * none, for a sign-in that named one.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import { RequestError } from '../Accounts.js'
import * as User from './User.js'

/** The organization that each sign-in names. */
const organization = 'org_4Fq2zX8mN1pR7tY0wK3hJ6vB'

describe('organization', () => {
  test('reads org_id and org_role, and none without a string org_id or a known org_role', () => {
    expect([
      User.organization({ org_id: organization, org_role: 'admin' }),
      User.organization({}),
      User.organization({ org_id: organization }),
      User.organization({ org_id: organization, org_role: 'guest' }),
      User.organization({ org_id: 1, org_role: 'owner' }),
    ]).toMatchInlineSnapshot(`
      [
        {
          "id": "org_4Fq2zX8mN1pR7tY0wK3hJ6vB",
          "role": "admin",
        },
        undefined,
        undefined,
        undefined,
        undefined,
      ]
    `)
  })
})

describe('assertOrganization', () => {
  /** Returns the refusal of `user` for `organization`, or `undefined`. */
  const refusal = (
    user: Pick<User.User, 'organization'>,
    named: string | undefined,
  ) => {
    try {
      User.assertOrganization(user, named)
      return undefined
    } catch (error) {
      return error instanceof RequestError
        ? {
            code: error.code,
            meta: error.meta,
            reason: error.reason,
            status: error.status,
          }
        : error
    }
  }

  test('refuses tokens of no organization for a sign-in that named one, such as from a Tempo ID that ignores organization', () => {
    expect(refusal({}, organization)).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "meta": {
          "organization": "org_4Fq2zX8mN1pR7tY0wK3hJ6vB",
        },
        "reason": "organization_membership_required",
        "status": 403,
      }
    `)
  })

  test('refuses tokens of another organization for a sign-in that named one', () => {
    expect(
      refusal(
        { organization: { id: 'org_000000000000000000000000', role: 'owner' } },
        organization,
      ),
    ).toMatchInlineSnapshot(`
      {
        "code": "access_denied",
        "meta": {
          "organization": "org_4Fq2zX8mN1pR7tY0wK3hJ6vB",
        },
        "reason": "organization_membership_required",
        "status": 403,
      }
    `)
  })

  test('accepts tokens of the named organization, and any tokens for a sign-in that named none', () => {
    expect([
      refusal(
        { organization: { id: organization, role: 'member' } },
        organization,
      ),
      refusal({}, undefined),
      refusal(
        { organization: { id: organization, role: 'member' } },
        undefined,
      ),
    ]).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        undefined,
      ]
    `)
  })
})
