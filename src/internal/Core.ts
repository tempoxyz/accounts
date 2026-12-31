/**
 * The operations of every instance beyond its session's reads: the authorization of the user's
 * Tempo ID session, the refresh of the session's tokens, and the read and the upgrade of the user's
 * Tempo Account.
 * @module
 */
import { Address } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import * as AccountActions from '../actions/account.js'
import * as Actions from './Actions.js'
import { RequestError, SupersededError } from '../Accounts.js'
import * as AccessKey from './AccessKey.js'
import * as Api from './Api.js'
import * as ClientId from './ClientId.js'
import * as Login from './Login.js'
import * as Permissions from '../Permissions.js'
import type * as Plugin from '../Plugin.js'
import * as Renewal from './Renewal.js'
import * as Request from './Request.js'
import * as Session from '../Session.js'
import * as InternalSession from './Session.js'
import type * as TempoAccount from './TempoAccount.js'
import * as SignIn from './SignIn.js'

/**
 * Requests the app's tokens, and an access key, for the user's Tempo ID session in the
 * browser, with no sign-in. Sets the instance's session, and returns it. Returns `undefined`, and
 * empties the session, when the browser holds no Tempo ID session.
 */
export function authorize(
  context: Plugin.Context,
  options: authorize.Options = {},
): Promise<authorize.ReturnType> {
  // The status shows the authorization, and the saved session that it renews.
  return context.session.authorize(async () => {
    const result = await runAuthorize(context, options)
    if (result instanceof RequestError) throw result
    return result
  })
}

type SessionChange = ReturnType<Plugin.Context['session']['change']>

export declare namespace authorize {
  type Parameters = {
    /**
     * The access key to request: what it may do, a function that returns it, or `false` for a
     * sign-in without an access key. Defaults to the instance's `accessKey`.
     */
    accessKey?: SignIn.AccessKeyOption
    /**
     * The Tempo Account the access key acts for, one of the user's accounts in the app's realms,
     * such as one of the `accounts` that `email.signIn` returns. Tempo ID keeps it as the app's
     * account for the rest of the browser's Tempo ID session. Defaults to that account, else the
     * user's oldest. An account that is not the user's fails with
     * [`foreign_account`](https://github.com/tempoxyz/id/blob/main/docs/errors.md#foreign_account).
     */
    account?: `0x${string}` | undefined
    /**
     * A message, which `challengeSignature` signs as `address`. Without an access key, the
     * signature is over its EIP-191 hash, as `personal_sign` signs it. With one, the key
     * authorization's `witness` binds that hash, and the signature is the key authorization's.
     * A sign-in on the app's page needs the `tempo-id:sign` scope.
     */
    challenge?: string | undefined
    /**
     * Whether the call reads `GET /v1/auth/session` before the authorization, so a visitor without
     * a Tempo ID session sends no refused request. With `false`, the authorization is the only
     * request. Use `false` where the user most likely holds the session, such as after an earlier
     * sign-in in the browser. Defaults to `true` without a held or saved session, except on a page
     * that reads Tempo ID's hint cookies (see `hint`), else `false`. Without a held or
     * saved session, the check starts beside the load of the authorization's module.
     */
    check?: boolean | undefined
    /** Runs the ceremony of a passkey that owns the account, in place of `navigator.credentials.get`. */
    getFn?: Actions.authorize.Options['getFn']
    /**
     * Whether a call without `check` and without a held or saved session reads Tempo ID's hint
     * cookies in place of the check. On a page under Tempo ID's account hint domain, such as
     * `wallet.tempo.xyz` for `id.tempo.xyz`, a browser without a hint cookie then sends no request.
     * Defaults to `true` for Tempo's Tempo ID at `id.tempo.xyz`, and `false` for another.
     */
    hint?: boolean | undefined
    /**
     * The organization ID, `org_` and 24 base62 characters, whose member signs in. The ID token and
     * the access token then name it as `org_id`, with the user's role as `org_role`. Needs the
     * `openid` scope. A user who is not a member fails with `organization_membership_required`.
     * Absent, a renewal of an expired session's account names that session's organization, and
     * any other request names none. `null` names none, also on a renewal, so a user who left the
     * organization signs in without it.
     */
    organization?: string | null | undefined
    /**
     * Whether a passkey that owns the account signs the access key on the page, so a call with
     * `true` runs from a click. With `'skip'`, a call with an access key and without a challenge
     * authorizes without the access key where only a passkey can sign it, in place of
     * `webauthn_required`, in the same request. For a user without a Tempo Account, it does so in a
     * second request, in place of `rejected`. Defaults to `false`.
     */
    passkey?: boolean | 'skip' | undefined
  }

  type Options = Parameters & {
    /**
     * Change snapshot taken before loading `Core`, so a sign-out or sign-in during the dynamic
     * import overtakes the restore.
     */
    change?: SessionChange | undefined
    /**
     * A check of the browser's Tempo ID session that started before the load of `Core`. The
     * authorization takes it in place of its own check, when it checks.
     */
    checked?: Actions.authorize.Options['checked']
    /**
     * Whether a refusal for a missing Tempo ID session keeps the held session, as for the restore
     * over a saved session with a stale handoff state. Defaults to `false`.
     */
    keep?: boolean | undefined
    /**
     * Whether the renewal of an expired access key that the sign-in named requests that access
     * key's permissions again, for the same lifetime, when the call names no `accessKey` and no other
     * `account`. `true` on an instance without `accessKey`. Defaults to `false`.
     */
    renew?: boolean | undefined
    /**
     * Whether the call restores the session in the background, as `session.get` does, such as with
     * `reauthorizeOnMount: { accessKey: false }`. A restore keeps the same user's session that another
     * context saved with an access key during the call also for `accessKey: false`. Defaults to
     * `false`.
     */
    restore?: boolean | undefined
  }

  type ReturnType =
    | (Session.Session & {
        /** Whether the account is a wallet.tempo passkey's that waits for its upgrade. */
        upgradeAvailable: boolean
      })
    | undefined
}

/**
 * Runs {@link authorize}. Returns the refusal of the access key that a renewal requests, which
 * `authorize` throws, and which `getSession` returns as no session. Throws any other error.
 */
export async function runAuthorize(
  context: Plugin.Context,
  parameters: authorize.Options,
): Promise<authorize.ReturnType | RequestError> {
  const { config } = context
  // The stored session loads first, so a sign-in that another tab saves later counts as newer.
  const held = await context.session.load()
  // The headless authorization names no `resource`, so its tokens are for Tempo ID's origin, which
  // the resource's API refuses. An instance with a resource thus sends none and keeps its session,
  // as the viem retry does, and signs in with a redirect, which names the resource. An empty list
  // names Tempo ID's origin, as no `resource` does. A session whose sign-in named a resource in its
  // own call holds tokens for that resource too, also an expired session that a renewal replaces.
  if (
    Request.resources(config).length > 0 ||
    scoped(held ?? context.session.renewing(), { config })
  ) {
    // Only a call that requests nothing beyond the held session returns it. A challenge, an access
    // key, a passkey, or another account needs a new authorization, which only a sign-in on a page
    // sends, so the call never returns the held session as its result. A local session is no
    // Tempo ID sign-in, so it never answers the call either, nor does a guest session.
    if (held && Session.tempoId(held) && holds(held, parameters))
      return { ...held, upgradeAvailable: false }
    if (!held) {
      // Without a session, the status settles as for an authorization that finds no Tempo ID
      // session.
      const change =
        parameters.change ?? context.session.change({ restore: true })
      if (!change.overtaken())
        await context.session.reload().catch(() => undefined)
      await change.commit(undefined)
    }
    throw new RequestError({
      code: 'interaction_required',
      field: 'resource',
      message:
        'Authorization refused: a session or an instance with `resource` authorizes only through a sign-in on a page. Sign in with a redirect or the dialog.',
      status: 0,
    })
  }
  // The authorization reads the browser's Tempo ID session, which a sign-in that completes first
  // replaces, so that sign-in overtakes it.
  const change = parameters.change ?? context.session.change({ restore: true })
  // The renewal of an access key that the sign-in named requests its permissions again, for the
  // same lifetime, so the session keeps an access key. It names the expired access key's account,
  // so Tempo ID refuses it for another user, and a renewal for another account requests none.
  // A switch of chain moves the kept session's access keys, so a renewal after one requests none
  // from the chain that the switch left.
  const renewed = context.session.renewing()
  const renewing = renewed?.accessKey
  const derived =
    parameters.renew &&
    parameters.accessKey === undefined &&
    // A lifetime that ended before the response renews without the derived access key, as its
    // expiry has passed.
    renewing?.lifetime &&
    renewing.lifetime > 0 &&
    (parameters.account === undefined ||
      Address.isEqual(parameters.account, renewing.account))
      ? {
          ...Permissions.fromAccessKey(renewing),
          expiry: Math.floor(Date.now() / 1000) + renewing.lifetime,
        }
      : undefined

  // A renewal keeps the organization of the expired session, unless the call names another
  // organization, `null` for none, or another account.
  const implicit = parameters.organization === undefined
  const organization = InternalSession.machines.organization({
    account: parameters.account,
    organization: parameters.organization,
    renewed,
  })

  // The app's own access key, which the sign-in named by its public key or as a Viem account, leaves
  // no material in the session, which keeps neither its public key nor its signer. A revoked access
  // key keeps none either. Its renewal could only request a new access key in its place, which the
  // app does not hold, or which the user revoked, so it refuses before any request, and the page
  // signs in again.
  const foreign =
    derived && !AccessKey.held(renewing)
      ? new RequestError({
          code: 'invalid_request',
          field: 'accessKey',
          message:
            "Renewal refused: the session keeps no signer of the expired access key, such as the app's own or a revoked one. Sign in again, with the app's `accessKey` for the app's own.",
          reason: 'missing_key',
          status: 0,
        })
      : undefined

  // The call refuses such a renewal before any request, so a restore shows the page's sign-in at once.
  // A renewal that `foreign` refuses keeps that refusal.
  const prompted =
    derived &&
    !foreign &&
    Renewal.refused({
      accessKey: renewing!,
      handoff: Object.keys(Login.header(config.url)).length > 0,
      passkey: parameters.passkey,
      session: renewed!,
      thirdParty: ClientId.thirdParty(config.clientId),
    })
      ? new RequestError({
          code: 'interaction_required',
          field: 'accessKey',
          message:
            "Renewal refused: only the account's passkey signs the access key, and `passkey: 'skip'` runs no prompt. Sign in again.",
          reason: 'webauthn_required',
          status: 0,
        })
      : undefined
  const refused = foreign ?? prompted

  // The access key may be absent, so the result may hold an access key or not.
  const result: Actions.authorize.ReturnType<number, boolean> | RequestError =
    await (
      refused
        ? Promise.reject(refused)
        : Actions.authorize(config, {
            accessKey:
              derived ??
              SignIn.accessKey(context, parameters.accessKey, {
                challenge: parameters.challenge !== undefined,
              }),
            account: derived
              ? (parameters.account ?? renewing?.account)
              : parameters.account,
            challenge: parameters.challenge,
            // A held or saved session shows that the user most likely holds the Tempo ID session. So
            // the call sends the authorization alone. Its `session_required` refusal returns no
            // session.
            // Without a held or saved session, `Actions.authorize` decides, from Tempo ID's hint
            // cookies where the page reads them.
            check:
              parameters.check ??
              (renewed === undefined && held === undefined ? undefined : false),
            checked: parameters.checked,
            getFn: parameters.getFn ?? config.getFn,
            hint: parameters.hint,
            // A renewal keeps the organization of the expired session, unless the call names another
            // organization or another account.
            organization,
            // A renewal never continues without the access key that the sign-in named, so it never
            // drops a derived access key.
            passkey:
              derived && parameters.passkey === 'skip'
                ? false
                : parameters.passkey,
          })
    )
      .catch(change.fail)
      .catch((error: unknown) => {
        // A renewal never continues without the access key that the sign-in named, so a session
        // with an access key never becomes one without, in this instance. A later instance, such as
        // after a reload, holds no expired access key, so it renews none. Tempo ID can refuse the
        // derived access key where an interactive sign-in grants it, such as for a passkey that must
        // sign it, for limits above the headless ceiling that a page sign-in approved, or for an
        // account of another user, whom the browser's Tempo ID session holds. The session then stays
        // empty, so the page shows its sign-in. A derived access key whose lifetime ends before the
        // request throws `expiry_passed` before it, and counts too, as does one whose stored
        // limits name one token twice, which throws `duplicate_limit` before its request. Any other
        // error rejects as it is, as an authorization without the access key rejects with it too:
        // a refusal of the app, such as `rejected` for its registration, a rate limit, a passkey
        // ceremony that failed on the page, and a failure without Tempo ID's answer.
        if (derived && refusal(error)) return error
        throw error
      })
  if (result instanceof RequestError) return result
  if (!result) {
    // A restore that authorizes over a saved session for a handoff state alone found that state
    // stale, which ends no session, so the held session stays.
    if (parameters.keep && held) return undefined
    // Another tab's sign-in that the store holds stays, so the empty result clears only this
    // instance's earlier session. An overtaken change commits nothing, so it adopts nothing either,
    // which a sign-out in progress would then keep.
    if (!change.overtaken())
      await context.session.reload().catch(() => undefined)
    await change.commit(undefined)
    return undefined
  }

  // The response lists the access key's account on the access key's chain. The session holds the
  // account on the instance's chain, so an access key on another chain leaves it out. Without an
  // access key, the session reads the account that Tempo ID selects, unless the instance signs
  // users in without one.
  const account = await (async () => {
    if ('accessKey' in result)
      return result.accessKey.chainId === config.chainId
        ? result.account
        : undefined
    if (config.account === false) return undefined
    // The response lists the accounts on the instance's chain, so no `GET /v1/account` follows.
    if ('account' in result) return result.account
    // A failed read leaves the session without the account, since Tempo ID issued the tokens, and
    // the commit saves them.
    return await SignIn.account(config, {
      getFn: (parameters.getFn ?? config.getFn) as never,
      userId: result.user.id,
    }).catch(() => undefined)
  })()
  // A renewal that Tempo ID grants with the derived expiry keeps the requested lifetime. The time
  // left at the response is shorter by the request's latency, which repeated renewals add up.
  const session = (() => {
    const session = SignIn.toSession({ ...result, account })
    if (!derived || !session.accessKey) return session
    if (
      KeyAuthorization.fromRpc(session.accessKey.keyAuthorization).expiry !==
      derived.expiry
    )
      return session
    return {
      ...session,
      accessKey: { ...session.accessKey, lifetime: renewing?.lifetime },
    }
  })()
  // Another tab's sign-in takes no lock here, so the store is read again. A sign-in there of another
  // user overtakes this authorization, as one in this instance does. Another tab's restore of the
  // same user does not.
  if (!change.overtaken()) {
    // A restore whose result holds no access key, such as for `passkey: 'skip'`, can keep the
    // session that the reload adopts in place of its result. A call with a challenge always commits
    // its result, whose `challengeSignature` the app verifies, and a call with `accessKey: false` its
    // result without an access key, except for a background restore, which never drops another
    // context's sign-in with an access key.
    const keeps =
      !session.accessKey &&
      parameters.challenge === undefined &&
      (parameters.accessKey !== false || !!parameters.restore)
    // The result keeps the same user's session that another context saved with an access key
    // during the call, such as another tab's sign-in, only for the account that the call names, or
    // that the result holds. A call that names an organization, or `null` for none, keeps only a
    // session of that organization. A call that names none keeps any, such as a background restore.
    const kept = (latest: Session.Any): latest is Session.TempoIdSession => {
      if (!keeps || !Session.tempoId(latest) || !latest.accessKey) return false
      if (
        parameters.organization !== undefined &&
        latest.user?.organization?.id !== session.user?.organization?.id
      )
        return false
      const wanted = parameters.account ?? session.account?.address
      const account = latest.accessKey.account ?? latest.account?.address
      return (
        wanted === undefined || (!!account && Address.isEqual(account, wanted))
      )
    }
    // The adoption runs the plugins' `afterSignIn` hooks where no commit follows it, as the commit would:
    // for another user's session, which overtakes the call, and for a session that the call keeps.
    const latest = await context.session
      .reload({
        hooks: (latest) =>
          InternalSession.machines.supersedes({
            held,
            implicit,
            latest,
            renewed,
            session,
          }) || kept(latest),
      })
      .catch(() => undefined)
    if (
      InternalSession.machines.supersedes({
        held,
        implicit,
        latest,
        renewed,
        session,
      })
    )
      throw new SupersededError()
    if (latest && latest !== held && kept(latest))
      return { ...latest, upgradeAvailable: result.upgradeAvailable }
  }
  await change.commit(session)
  return { ...session, upgradeAvailable: result.upgradeAvailable }
}

/**
 * Returns `error` as the refusal of an access key or of its account, by Tempo ID or before the
 * request. Returns `false` for any other error, such as a refusal of the app. The refusal's `field`
 * decides: `account`, or a path in the instance's `accessKey` or in the request's
 * `key_authorization`.
 */
function refusal(error: unknown): error is RequestError {
  // A server error carries no answer about the access key.
  if (!(error instanceof RequestError) || error.status >= 500) return false
  return (
    error.field === 'account' ||
    /^(accessKey|key_authorization)(\.|$)/.test(error.field ?? '')
  )
}

export { refresh } from './Refresh.js'

/**
 * Returns the user's Tempo Account that Tempo ID selects for the app, on the instance's chain, and
 * creates one for a user who has none in the app's realms. Returns `undefined` when the realms hold
 * no account and the app's realm cannot create one.
 */
export function getAccount(
  context: Plugin.Context,
  parameters: getAccount.Parameters = {},
): Promise<TempoAccount.TempoAccount | undefined> {
  return AccountActions.get(context.config, {
    accessToken: parameters.accessToken,
    chain: parameters.chainId ?? context.config.chainId,
    getFn: parameters.getFn ?? context.config.getFn,
  })
}

export declare namespace getAccount {
  type Parameters = {
    /**
     * The app's access token, which authenticates the read in place of the session cookie. Defaults
     * to the session's access token outside a browser and on a page outside Tempo ID's host, and to
     * none on Tempo ID's own pages.
     */
    accessToken?: string | undefined
    /**
     * The chain to read the account on, such as the chain that a page shows. Defaults to the
     * instance's chain at the call.
     */
    chainId?: number | undefined
    /** Runs the ceremony of a passkey owner of the account, in place of `navigator.credentials.get`. */
    getFn?: AccountActions.get.Options['getFn']
  }
}

/**
 * Returns whether the held session answers `parameters` as it is: the call names no challenge, no
 * access key, no passkey, and no account other than the session's own.
 */
function holds(session: Session.Session, parameters: authorize.Options) {
  if (parameters.challenge !== undefined) return false
  if (parameters.accessKey !== undefined) return false
  // `'skip'` runs no ceremony, so it holds the session as `false` does.
  if (parameters.passkey === true) return false
  // A session of another organization, or of none, holds no claims of the requested one, and a
  // session of an organization holds claims that a call naming none (`null`) leaves out.
  if (
    parameters.organization !== undefined &&
    session.user?.organization?.id !== (parameters.organization ?? undefined)
  )
    return false
  if (parameters.account === undefined) return true
  const { account } = parameters
  return [
    session.accessKey?.account,
    session.account?.address,
    session.address,
  ].some((entry) => entry !== undefined && Address.isEqual(entry, account))
}

/**
 * Returns whether the access token of `session` names a resource outside Tempo ID, as the tokens of
 * a sign-in that named `resource` in its own call do. `false` without a session or an access token.
 */
function scoped(
  session: Session.Any | undefined,
  options: scoped.Options,
): boolean {
  if (!session?.accessToken) return false
  return Api.grant(options.config, session.accessToken).resource !== undefined
}

declare namespace scoped {
  type Options = {
    /** The instance's configuration, whose `url` and `scope` read the token. */
    config: Plugin.Context['config']
  }
}

/** Parameters and options for `session.get`. */
export declare namespace getSession {
  type Parameters = {
    /**
     * Whether a call that finds no session, or an expired one, authorizes the browser's Tempo ID
     * session, as `authorize` does: `true`, the parameters of that authorization, or a function that
     * authorizes and returns the session, such as one that calls `authorize` with a fallback.
     * With `true` or the parameters, a refusal that only an interactive sign-in resolves, such as
     * `webauthn_required`, returns `undefined`. `session.get` lists the instances that run no
     * authorization. Defaults to `false`.
     */
    reauthorize?:
      | boolean
      | authorize.Parameters
      | (() => Promise<Session.Any | undefined>)
      | undefined
  }

  type Options = Parameters & {
    /**
     * Returns whether the instance is `signedOut` after a sign-out without `everywhere`, or during
     * the logout of one with it, in this instance or in another tab, so the call skips the
     * authorization, and its status stays `signedOut`. Absent, every call with `reauthorize` holds the status.
     */
    declined?: (() => boolean) | undefined
    /**
     * Runs a callback inside the authorization, the plugins' `restore` hooks or a function
     * `reauthorize`, so a read of the session in it waits for no authorization that waits for it.
     * Absent, the callback runs as it is.
     */
    delegate?: (<value>(fn: () => Promise<value>) => Promise<value>) | undefined
    /**
     * Whether a renewal of an access key that the sign-in named requests that access key's
     * permissions again, when the call names no `accessKey`. `true` on an instance without
     * `accessKey`. Defaults to `false`.
     */
    renew?: boolean | undefined
    /** Runs the plugins' `restore` hooks, such as a redirect's callback. */
    restore: () => Promise<void>
    /**
     * Returns whether a sign-out without `everywhere` followed the last sign-in, which stops
     * `reauthorize`. Absent, nothing stops it.
     */
    signedOut?: (() => Promise<boolean>) | undefined
  }
}

/**
 * Upgrades a wallet.tempo passkey's account in place to a configurable account, when a sign-in
 * returns `upgradeAvailable: true`. The session's access key registers first, so it keeps working after the
 * upgrade. The passkey signs once. Sets the session's account to the upgraded account, and returns
 * it.
 */
export async function upgradeAccount(
  context: Plugin.Context,
  parameters: upgradeAccount.Parameters = {},
  snapshot?: {
    chainId: number
    current: Session.Any | undefined
  },
): Promise<TempoAccount.TempoAccount> {
  const current = snapshot ? snapshot.current : await context.session.load()
  const chainId = snapshot ? snapshot.chainId : context.chain.get()
  const accessKey = current?.accessKey
  const upgraded = await AccountActions.upgrade(context.config, {
    // The session's own access key signs its registration, also one with material that the store kept.
    ...(accessKey && AccessKey.held(accessKey)
      ? { signer: AccessKey.toAccount(AccessKey.from(accessKey)) }
      : {}),
    accessKey,
    chain: chainId,
    getFn: parameters.getFn ?? context.config.getFn,
  })
  if (current)
    // Another tab can refresh the tokens during the upgrade, so the account merges into the latest
    // stored session of the same user, under the lock that a refresh holds.
    await context.session.exclusive(async (hold) => {
      const latest = await context.session.reload()
      // An account belongs to one chain, so a switch during the upgrade keeps the session's account.
      if (context.chain.get() !== chainId) return
      if (!Session.same(latest, current) || Session.guest(latest)) return
      // A sign-in of the same user for another account during the upgrade keeps that account.
      const address =
        latest.accessKey?.account ?? latest.account?.address ?? latest.address
      if (address && !Address.isEqual(address, upgraded.address)) return
      const change = context.session.change({
        hold,
        locked: true,
        update: true,
      })
      await change.commit({ ...latest, account: upgraded })
    })
  return upgraded
}

export declare namespace upgradeAccount {
  type Parameters = {
    /** Runs the passkey's ceremony in place of `navigator.credentials.get`. */
    getFn?: AccountActions.upgrade.Options['getFn']
  }
}
