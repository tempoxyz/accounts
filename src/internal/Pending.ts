/**
 * A sign-in redirect in progress, which an app keeps until Tempo ID redirects back.
 * @module
 */
import type { KeyAuthorization } from 'ox/tempo'
import type * as AccessKey from './AccessKey.js'
import type * as Claim from './Claim.js'

/**
 * A redirect that authorizes a new access key, with its material. {@link WithoutAccessKey}
 * authorizes none, and {@link Addressed} authorizes another party's.
 */
export type Pending = AccessKey.Material &
  Base & {
    /** Absent, since the redirect authorizes an access key. */
    accessKey?: undefined
  }

/** A redirect that authorizes an access key that another party holds, by its address. */
export type Addressed = Base & {
  /** `'address'`, since another party holds the access key, so the redirect keeps no material. */
  accessKey: 'address'
}

/** What every sign-in redirect keeps. */
type Base = {
  /** The chain of the instance that started the redirect. Absent in a redirect of an earlier version. */
  chainId?: number | undefined
  /** `true` when the request sent a challenge, whose signature the token response must carry. */
  challenge?: true | undefined
  /**
   * The claim that the request sent, with the key authorization of its access key, if any, which
   * the authorization keeps. The callback signs the claim's transaction with the key. Absent
   * without a claim. It holds no secret.
   */
  claim?:
    | (Claim.Claim & {
        /** The key authorization of the claim's access key, which the account signed. */
        keyAuthorization?: KeyAuthorization.Rpc | undefined
      })
    | undefined
  /** The app that started the redirect. Absent in a redirect of an earlier version. */
  clientId?: string | undefined
  /**
   * The origin of the Tempo ID deployment that the redirect signed in at, whose token endpoint
   * redeems its code. Absent in a redirect of an earlier version.
   */
  issuer?: string | undefined
  /**
   * The access key's expiry and the seconds from the request to it, which a renewal requests again,
   * if Tempo ID grants that expiry. Absent without an access key of the app's own, for one that
   * never expires, and in a redirect of an earlier version.
   */
  lifetime?: { expiry: number; seconds: number } | undefined
  /**
   * The organization ID that the request named, whose membership the ID token must name. Absent for
   * a request that named none, and in a redirect of an earlier version.
   */
  organization?: string | undefined
  /** Where Tempo ID redirects back to. The code exchange repeats it. */
  redirectUri: string
  /**
   * `web_message` when the request asked Tempo ID's page to post the authorization, which
   * `Actions.redirect.handleResult` then completes. Absent when the callback carries a code.
   */
  responseMode?: 'web_message' | undefined
  /**
   * `true` when the redirect requested `prompt=none`, `false` for an interactive redirect, or
   * absent in a redirect of an earlier version.
   */
  silent?: boolean | undefined
  /** The value that the callback must echo, so a forged callback fails. */
  state: string
  /** The public ID token issuer for a posted result when configured separately. */
  tokenIssuer?: string | undefined
  /** The PKCE verifier that redeems the code. */
  verifier: string
}

/** A redirect that authorizes no access key. */
export type WithoutAccessKey = Base & {
  /** `false`, since the redirect authorizes no access key. */
  accessKey: false
}

/**
 * Instantiates a {@link Pending}, an {@link Addressed}, or a {@link WithoutAccessKey}.
 *
 * @example
 * ```ts
 * const pending = Pending.from(await unseal(c, 'oauth'))
 * ```
 */
export function from<
  const value extends Addressed | Pending | WithoutAccessKey,
>(value: value): value {
  return value
}
