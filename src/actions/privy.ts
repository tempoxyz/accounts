/**
 * Signs the user in with a Privy identity token, through the token exchange of `/oauth2/token`.
 * @module
 */
import { Base64, type Hex } from 'ox'
import { AccountConfig, KeyAuthorization } from 'ox/tempo'
import { type Config, RequestError } from '../Accounts.js'
import type { WithAccount } from '../Permissions.js'
import * as AccessKey from '../internal/AccessKey.js'
import * as AccessKeyMeta from '../internal/AccessKeyMeta.js'
import * as Api from '../internal/Api.js'
import * as ApiAccount from '../internal/ApiAccount.js'
import type { Authorization } from '../internal/Authorization.js'
import * as Headless from '../internal/Headless.js'
import { keyAuthorization, resources } from '../internal/Request.js'
import type { TempoAccount } from '../internal/TempoAccount.js'
import type { Tokens } from '../internal/Tokens.js'
import type { User } from '../internal/User.js'

/**
 * Exchanges the user's Privy identity token for the user's tokens, through the token exchange
 * ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693)) at `/oauth2/token`. Tempo ID verifies the
 * token against the app's Privy app, and signs in the user of its verified email, or creates the
 * user. If the token names the user's Privy embedded wallet, Tempo ID links its address, and
 * `account` is the wallet's Tempo Account. Tempo ID receives no credential of the wallet, so only
 * the app signs for that account. Only a first-party app that Tempo registered with a Privy app
 * exchanges a token.
 *
 * With `accessKey`, `wallet` signs the access key's digest on the device, and the exchange returns
 * the authorized access key as `accessKey` and `signer`. Tempo ID only attaches the wallet's
 * signature, within the headless ceiling.
 *
 * On a chain with configurable accounts, the wallet's root account upgrades in place, with the
 * wallet as its only owner. `wallet` signs the upgrade after the page checks its transaction. A
 * sign-in with `skipUpgrade`, or without `wallet.sign`, skips it. Tempo ID never signs as the wallet.
 *
 * On a chain with configurable accounts, `account` names a returning user's passkey account, which
 * takes the wallet as an owner. The passkey approves that once, on this page, through `getFn`. The
 * returned `account` is then the passkey account, and the wallet signs its access keys alone. The
 * wallet keeps its own account. Without `account`, the user signs in to the wallet's own account.
 *
 * @throws {TypeError} Before any request, for `accessKey` without a `wallet` that has `sign`.
 * @throws {Accounts.RequestError} With `interaction_required` on `resource` and status 0, before any
 *   request, for an instance with `resource`. The exchange issues only Tempo ID's tokens, so that
 *   instance signs in with a redirect or the dialog.
 * @throws {Accounts.RequestError} With `server_error` and status 0, when the exchange receives no
 *   response, such as offline. Exchange the token again.
 * @throws {Accounts.RequestError} With `unexpected` and status 0, before the wallet or the passkey
 *   signs, when a step of the response names another account than `account`, or an unknown step,
 *   or when an upgrade's transaction does more than a sponsored upgrade of the wallet's own
 *   account, or for an upgrade after `skipUpgrade`. Also for tokens that name another account
 *   than `account`, whose refresh token the action revokes.
 * @throws {Accounts.RequestError} When Tempo ID refuses the exchange, with one of these `reason`
 *   values, which [Errors](https://github.com/tempoxyz/id/blob/main/docs/errors.md) describes:
 *   - `subject_token_invalid`: The identity token does not verify for the app, such as an expired
 *     token, or it names a guest or no email. Request a new identity token from Privy.
 *   - `token_exchange_not_permitted`: The app has no Privy app.
 *   - `upstream_unavailable`: Privy's keys did not load. Retry later.
 *   - `invalid_field`: The wallet's signature recovers to another address than the identity
 *     token's wallet, or the token names no embedded wallet.
 *   - `rejected`: The wallet links to no account of the user, such as one that another user
 *     holds. Sign in without `accessKey`.
 *   - A refusal of the headless ceiling, such as `expiry_exceeds_maximum`, for `accessKey`.
 *   - `foreign_account`: The user holds no account at `account` in the app's realms.
 *   - `webauthn_required`: The passkey did not approve the wallet as an owner, such as a dismissed
 *     prompt, or `account` cannot take the wallet from this page. Sign in again, or name no account.
 *   - `webauthn_rejected`: The passkey's approval expired or does not verify. Sign in again.
 *   - `invalid_field` on `upgrade_challenge`: The upgrade expired or another request spent it.
 *     Sign in again.
 *
 * @example
 * ```ts
 * const { identityToken } = useIdentityToken()
 * const { account, user } = await Actions.privy.signIn(auth, { identityToken })
 *
 * // With an access key that the embedded wallet signs.
 * const { signer } = await Actions.privy.signIn(auth, {
 *   accessKey: { expiry: '7d', limits: [{ limit: 100_000_000n, token }] },
 *   identityToken,
 *   wallet,
 * })
 *
 * // With the wallet added as an owner of the user's passkey account.
 * await Actions.privy.signIn(auth, { account: passkeyAccount, accessKey, identityToken, wallet })
 * ```
 */
export async function signIn(
  auth: Config,
  options: signIn.Options,
): Promise<signIn.ReturnType> {
  // A request without a response, such as offline, throws `server_error` with status 0.
  const offline = Api.answered(auth, {
    message:
      'The token exchange received no response. Check the connection, and exchange the token again.',
  })
  const { accessKey, wallet } = options
  // The exchange runs on one chain, which its request and the check of an upgrade both name, also
  // when the instance switches chains during the exchange.
  const chainId = options.chainId ?? auth.chainId
  // The exchange names no `resource`, so its tokens are for Tempo ID's origin, which the resource's
  // API refuses.
  if (resources(auth).length > 0)
    throw new RequestError({
      code: 'interaction_required',
      field: 'resource',
      message:
        "Sign-in refused: the token exchange issues only Tempo ID's tokens, and the instance names `resource`. Sign in with a redirect or the dialog.",
      status: 0,
    })
  const sign = wallet?.sign
  if (accessKey && (!wallet || !sign))
    throw new TypeError(
      'Missing `wallet`: the embedded wallet signs the access key as its own account. Pass `wallet` with `address` and `sign`, or remove `accessKey`.',
    )
  const resolved = accessKey ? await AccessKey.resolve(accessKey) : undefined
  // The wallet's signature binds the expiry, so the request names one, and Tempo ID fills none.
  const request =
    resolved && accessKey && wallet
      ? keyAuthorization(auth, {
          accessKey: {
            ...accessKey,
            account: resolved.signer,
            chainId: accessKey.chainId ?? chainId,
            expiry: accessKey.expiry ?? AccessKeyMeta.defaultExpiry,
          },
          account: options.account ?? wallet.address,
        })
      : undefined
  // The wallet signs only digests that the page derives from its own access key. A step names the
  // account and its configuration's version, never a digest, so Tempo ID cannot have the wallet sign
  // another access key.
  const digest = (step?: { account: Hex.Hex; version: Hex.Hex }) => {
    const payload = KeyAuthorization.getSignPayload(
      KeyAuthorization.from({
        ...(step ? { account: step.account } : {}),
        address: request!.address,
        chainId: BigInt(request!.chainId),
        expiry: request!.expiry,
        limits: request!.limits?.map((entry) => ({
          limit: BigInt(entry.limit),
          ...(entry.period ? { period: entry.period } : {}),
          token: entry.token,
        })),
        scopes: request!.scopes,
        type: request!.keyType,
        ...(request!.witness ? { witness: request!.witness } : {}),
      } as never),
    )
    if (!step) return payload
    return AccountConfig.getSignPayload({
      account: step.account,
      config: { version: BigInt(step.version) },
      payload,
    })
  }
  const signature = request && sign ? await sign({ hash: digest() }) : undefined
  const base = {
    ...(options.account ? { account: options.account } : {}),
    // Without an access key, the chain names where the response lists the user's accounts, and the
    // chain of the named account that takes the wallet as an owner. An instance with
    // `account: false` reads none, so only a named account or an upgrade makes the request name
    // the chain.
    ...(!request &&
    (options.account ||
      auth.account !== false ||
      (sign && !options.skipUpgrade))
      ? { chain_id: String(chainId) }
      : {}),
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    ...(request
      ? {
          key_authorization: Base64.fromString(JSON.stringify(request), {
            pad: false,
            url: true,
          }),
        }
      : {}),
    scope: auth.scope,
    // Only a wallet that signs upgrades its root account, so a sign-in without one skips it.
    ...(sign && !options.skipUpgrade ? {} : { skip_upgrade: 'true' }),
    subject_token: options.identityToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
  }
  const first = (await Api.token(offline, {
    ...base,
    ...(signature ? { key_authorization_signature: signature } : {}),
  })) as Api.TokenResponse & { next?: Step | undefined }
  // A configurable account that the wallet co-owns binds its address and configuration version in
  // the digest, which a step names. A returning user's passkey first approves the wallet as an owner
  // of the passkey account. A step holds no tokens.
  const body = await (async () => {
    const { next } = first
    if (!next) return first
    // Tempo ID returns a step only for the account that the request names, so the wallet and the
    // passkey sign for no other account, and for no step type that the client does not know.
    if (
      !Headless.signsStep(next, {
        account: options.account,
        wallet: wallet?.address,
      })
    )
      throw new RequestError({
        code: 'server_error',
        message:
          'Token exchange refused: the response names a step for another account than the request. Exchange the token again.',
        reason: 'unexpected',
        status: 0,
      })
    // A sign-in without an access key needs only the passkey's approval.
    const assertion =
      next.type === 'owner_approval'
        ? await approve({ getFn: options.getFn ?? auth.getFn, step: next })
        : undefined
    // The wallet signs an upgrade only after the page checks its whole transaction. The check
    // loads only for a sign-in that receives the step.
    const upgrade =
      next.type === 'wallet_upgrade'
        ? await (async () => {
            const WalletUpgrade = await import('../internal/WalletUpgrade.js')
            // A sign-in that skips the upgrade signs none, whatever the response asks.
            const hash =
              wallet && sign && !options.skipUpgrade
                ? WalletUpgrade.digest(next, {
                    // The upgrade's chain is the one that the request named.
                    chainId: request ? Number(request.chainId) : chainId,
                    wallet: wallet.address,
                  })
                : undefined
            if (!hash || !sign)
              throw new RequestError({
                code: 'server_error',
                message:
                  "Token exchange refused: the response asks for an upgrade that the sign-in skips, or one that does more than a sponsored upgrade of the wallet's own account. Exchange the token again.",
                reason: 'unexpected',
                status: 0,
              })
            return {
              upgrade_challenge: hash,
              upgrade_signature: await sign({ hash }),
            }
          })()
        : undefined
    return await Api.token(offline, {
      ...base,
      ...(request && sign
        ? { key_authorization_signature: await sign({ hash: digest(next) }) }
        : {}),
      ...(assertion ? { passkey_assertion: JSON.stringify(assertion) } : {}),
      ...upgrade,
    })
  })()
  // A refused response's refresh token is revoked, since no session holds it. The raw response
  // names it, also when the tokens do not parse.
  return await Headless.revoking(auth, {
    body: { tokens: body as Api.Headless['tokens'] },
    fn: (): signIn.ReturnType => {
      // A response for another account than the request's names no account that the caller chose.
      if (
        options.account &&
        typeof body.account === 'string' &&
        body.account.toLowerCase() !== options.account.toLowerCase()
      )
        throw new RequestError({
          code: 'server_error',
          message:
            'Token exchange refused: the response names another account than the request. Exchange the token again.',
          reason: 'unexpected',
          status: 0,
        })
      const tokens = Api.tokens(body)
      const account = toAccount(body, {
        account: options.account,
        getFn: options.getFn ?? auth.getFn,
      })
      if (resolved)
        return {
          ...ApiAccount.authorization(
            {
              account: body.account,
              key_authorization: body.key_authorization,
              tokens,
            },
            resolved,
          ),
          ...(account ? { account } : {}),
        }
      return {
        ...tokens,
        ...(account ? { account } : {}),
        user: Api.user(tokens),
      }
    },
  })
}

export declare namespace signIn {
  type Options = {
    /**
     * The user's passkey account, which takes the wallet as an owner once its passkey approves.
     * Absent, the user signs in to the wallet's own account.
     */
    account?: `0x${string}` | undefined
    /**
     * What the app's access key may do, which `wallet` signs as its own account. Its expiry
     * defaults to one day. Absent, the exchange authorizes no access key.
     */
    accessKey?: WithAccount | undefined
    /**
     * The chain of the exchange, which lists the user's accounts and upgrades the wallet's account.
     * Defaults to the instance's chain at the call.
     */
    chainId?: number | undefined
    /**
     * Runs the ceremony of the passkey that approves the wallet as an owner of the user's passkey
     * account. Defaults to the instance's `getFn`, else `navigator.credentials.get`.
     */
    getFn?: Config['getFn'] | undefined
    /** The user's Privy identity token, such as from Privy's `useIdentityToken`. */
    identityToken: string
    /**
     * Whether the sign-in keeps the wallet's root account without its upgrade to a configurable
     * account. Defaults to `false`. A sign-in without `wallet.sign` always skips the upgrade.
     */
    skipUpgrade?: boolean | undefined
    /** The user's embedded wallet, which signs the access key's digest. Needed with `accessKey`. */
    wallet?: Wallet | undefined
  }

  /**
   * The user's embedded wallet, such as a Viem account with `sign`. `sign` returns the wallet's raw
   * secp256k1 signature of `hash`, as Privy's `secp256k1_sign` returns it.
   */
  type Wallet = {
    /** The wallet's address, which the identity token names. */
    address: `0x${string}`
    /** Signs `hash` with the wallet's key, without a message prefix. */
    sign?: ((parameters: { hash: Hex.Hex }) => Promise<Hex.Hex>) | undefined
  }

  type ReturnType = Tokens &
    Partial<Pick<Authorization, 'accessKey' | 'signer'>> & {
      /** The Tempo Account of the user's linked Privy embedded wallet. Absent without one. */
      account?: TempoAccount | undefined
      /** The signed-in user, from the ID token. */
      user: User
    }
}

/** A step of the token exchange, which returns no tokens. */
type Step =
  | {
      /** The account whose access key the wallet signs. */
      account: `0x${string}`
      /** The step: the wallet signs the digest of a configurable account that it co-owns. */
      type: 'wallet_signature'
      /** The account's configuration version, which the access key's digest binds. */
      version: Hex.Hex
    }
  | {
      /** The passkey account that the wallet joins as an owner. */
      account: `0x${string}`
      /** The change's digest, which the passkey signs as its WebAuthn challenge. */
      challenge: Hex.Hex
      /** The ID of the passkey that approves. */
      credentialId: string
      /** The passkey's relying party ID. */
      rpId: string
      /** The step: the passkey approves the wallet as an owner of its account. */
      type: 'owner_approval'
      /** The account's configuration version after the change, which the access key's digest binds. */
      version: Hex.Hex
    }
  | {
      /** The wallet's own account, which upgrades in place with the wallet as its only owner. */
      account: `0x${string}`
      /** The upgrade transaction's signing digest, which the wallet signs. */
      challenge: Hex.Hex
      /** The upgrade's chain ID, as hex. */
      chainId: Hex.Hex
      /** The unsigned upgrade transaction, serialized. */
      transaction: Hex.Hex
      /** The step: the wallet signs the upgrade of its own account. */
      type: 'wallet_upgrade'
      /** The upgraded account's configuration version, which the access key's digest binds. */
      version: Hex.Hex
    }

/**
 * Signs the passkey step of an `owner_approval` step on the page, and returns the assertion. A
 * failed ceremony, such as a dismissed prompt, throws `webauthn_required`.
 */
async function approve(options: approve.Options) {
  const { getFn, step } = options
  const { Authentication } = await import('../internal/WebAuthn.js')
  const deserialized = Authentication.getOptions({
    challenge: step.challenge,
    credentialId: step.credentialId,
    rpId: step.rpId,
    userVerification: 'required',
  })
  const signed = await Authentication.sign(
    // ox reads `getFn` beside request options at runtime, which its types admit only beside a challenge.
    getFn ? ({ ...deserialized, getFn } as never) : deserialized,
  ).catch((error: unknown) => {
    throw new RequestError({
      cause: error,
      code: 'interaction_required',
      message:
        "Passkey ceremony failed: the account's passkey did not approve the wallet as an owner on this page. Sign in again, and approve with the passkey.",
      reason: 'webauthn_required',
      status: 0,
    })
  })
  return Authentication.serializeResponse(signed)
}

declare namespace approve {
  type Options = {
    /** Runs the passkey's ceremony. Defaults to `navigator.credentials.get`. */
    getFn?: Config['getFn'] | undefined
    /** The `owner_approval` step. */
    step: Extract<Step, { type: 'owner_approval' }>
  }
}

/**
 * Returns the Tempo Account of the exchange's response: the account that it names, else the
 * account that the request names, else its first account. A named account that the response does
 * not list returns none, since its first account is another one. An account that the client cannot
 * rebuild, or a malformed list, returns none, so the sign-in still sets its session, as every other
 * sign-in does. A passkey account that the wallet joined signs through `getFn`.
 */
function toAccount(
  body: Api.TokenResponse,
  options: toAccount.Options,
): TempoAccount | undefined {
  const { getFn } = options
  if (!Array.isArray(body.tempo)) return undefined
  const named =
    typeof body.account === 'string' ? body.account : options.account
  const listed = named
    ? body.tempo.find(
        (entry) =>
          typeof entry?.address === 'string' &&
          entry.address.toLowerCase() === named.toLowerCase(),
      )
    : body.tempo[0]
  if (!listed) return undefined
  try {
    return ApiAccount.tempoAccount(listed, getFn ? { getFn } : {})
  } catch {
    return undefined
  }
}

declare namespace toAccount {
  type Options = {
    /** The account that the request names. Absent, the response's first account applies. */
    account?: `0x${string}` | undefined
    /** Runs the ceremony of a passkey owner of the account. */
    getFn?: Config['getFn'] | undefined
  }
}
