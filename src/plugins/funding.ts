/**
 * The plugin of Tempo ID's deposit page, which an app opens for the signed-in user's Tempo Account
 * after the sign-in. Every instance holds it, so an app passes it only to set its options.
 * @module
 */
import * as FundingActions from '../actions/funding.js'
import { GuestSessionError, LocalSessionError } from '../Accounts.js'
import * as Api from '../internal/Api.js'
import * as ClientId from '../internal/ClientId.js'
import * as LinkedWallet from '../internal/LinkedWallet.js'
import * as Popup from '../internal/Popup.js'
import * as Refresh from '../internal/Refresh.js'
import * as Plugin from '../Plugin.js'
import * as Session from '../Session.js'

/**
 * A third-party app holds no address of the user's Tempo Account on the deposit's chain, so the
 * deposit page has no account to fund. `funding.open` and `funding.preload` throw it before any
 * popup or request, since Tempo ID returns accounts only to a first-party app. The fix is a sign-in
 * with an access key on the chain, whose response names the account, or an `address`.
 */
export class AddressRequiredError extends Error {
  override readonly name = 'Plugins.funding.AddressRequiredError'

  constructor() {
    super(
      'No account address: a third-party app reads no account from Tempo ID. Sign in with an access key on the deposit chain, or pass `address`.',
    )
  }
}

/**
 * The session holds no user, so the deposit page has no account to fund. `funding.open` throws it
 * when the instance holds no session, or the read of the session's account returns none. The fix is
 * a sign-in before the call.
 */
export class SignedOutError extends Error {
  override readonly name = 'Plugins.funding.SignedOutError'

  constructor() {
    super(
      'The instance holds no session, so the deposit page has no account. Sign the user in before `funding.open`.',
    )
  }
}

/**
 * Returns the plugin of Tempo ID's deposit page, which adds `funding.open`, `funding.preload`, and
 * `funding.complete`. Every instance holds it with the default options, so an app passes it only to
 * set them. `open` opens the deposit page for the session's Tempo Account, in a frame, in a popup,
 * or through a redirect. `preload` loads the frame ahead of `open`, so the dialog shows the page at
 * once. The page returns to one of the app's registered redirect URIs, as
 * [Deposit page of an app](https://github.com/tempoxyz/id/blob/main/docs/funding-hints.md#deposit-page-of-an-app)
 * describes.
 *
 * The plugin needs a browser page, for the popup or the redirect.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { funding } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({
 *   plugins: [funding({ redirectUri: 'https://app.example/wallet' })],
 * })
 *
 * button.addEventListener('click', async () => {
 *   const result = await accounts.funding.open({ amount: '10', currency: 'USD' })
 *   if (result?.status === 'received') await refreshBalance()
 * })
 * ```
 */
export function funding(options: funding.Options = {}) {
  return Plugin.from({
    actions: (context) => {
      // The last account that `resolve` read, so a `preload` and its `open` read it once. A new
      // session, such as after a refresh or a sign-out, reads it again.
      let read:
        | {
            address: `0x${string}`
            chainId: number
            session: Session.Any
          }
        | undefined
      /**
       * Returns the session's Tempo Account on `chainId`, or the read that returns it. Without
       * `chainId`, the account is the instance's chain's, which the deposit page names. The
       * session's account belongs to the instance's chain, and each access key to its own chain, so
       * a chain without either reads its own account. A third-party app reads none, so for a loaded
       * session without either, it throws {@link AddressRequiredError}.
       */
      const resolve = (chainId: number | undefined) => {
        /** Returns the count of unlinks of `session`, which each `account.unlink` raises. */
        const unlinksOf = (session: Session.Any) =>
          'unlinks' in session ? (session.unlinks ?? 0) : 0
        const own = (session: Session.Any | undefined, chain: number) => {
          // An unlink can remove an account that only linked wallets own, or that an access key
          // names, so it is read again.
          const held = LinkedWallet.held(session, {
            chainId: chain,
            selected: context.config.chainId,
          })
          if (held?.reused) return held.address
          // Tempo ID refuses a third-party app's account read, and links no wallet for it, so it
          // keeps the address that it holds.
          if (held && ClientId.thirdParty(context.config.clientId))
            return held.address
          if (session && read?.session === session && read.chainId === chain)
            return read.address
          return undefined
        }

        const held = context.session.get()
        const found = own(held, chainId ?? context.config.chainId)
        if (found) return found
        // Tempo ID refuses a third-party app's access token on the account read, and grants its page
        // no CORS for it, so the call throws before any popup or request.
        if (held && ClientId.thirdParty(context.config.clientId)) {
          if (Session.local(held)) throw new LocalSessionError()
          throw new AddressRequiredError()
        }

        // The store loads the session, and a sign-in that read no account, such as through a
        // redirect, reads it with a live access token.
        const load = async (): Promise<`0x${string}`> => {
          // The stored chain selection loads first, so a call without `chainId` reads the account
          // on the chain that the deposit page names.
          await context.chain.load().catch(() => undefined)
          const session =
            context.session.get() ?? (await context.session.load())
          if (!session) throw new SignedOutError()
          // The instance's chain when the read starts, which a switch during the reads below leaves.
          const selected = context.config.chainId
          const chain = chainId ?? selected
          const found = own(session, chain)
          if (found) return found
          if (ClientId.thirdParty(context.config.clientId)) {
            if (Session.local(session)) throw new LocalSessionError()
            throw new AddressRequiredError()
          }

          const AccountActions = await import('../actions/account.js').catch(
            (error: unknown) => Api.unloaded(error, { noun: 'funding' }),
          )
          // An account that the session names but cannot reuse is read at its own address, so the
          // read confirms it. If the user no longer holds it, such as an unlinked wallet's, the
          // deposit page opens for the account that the user selected.
          const named = LinkedWallet.held(session, {
            chainId: chain,
            selected,
          })?.address
          const unlinks = unlinksOf(session)
          const account = await AccountActions.get(context.config, {
            accessToken: await accessToken(context, { session }),
            chain,
            ...(named ? { preferred: named } : {}),
          })
          if (!account) throw new SignedOutError()
          // A sign-out, or another user's sign-in, during the read ends the call, since the account
          // is the earlier session's.
          const current = context.session.get()
          if (!current || Session.subject(current) !== Session.subject(session))
            throw new SignedOutError()
          // An unlink during the read can remove the account that the read returns, so the call
          // reads the account again for the session that the unlink left.
          if (unlinksOf(current) !== unlinks) return await load()
          // The deposit page names the instance's chain when it opens, so a switch during the read
          // reads the account on the new chain.
          if (chainId === undefined && context.config.chainId !== chain)
            return await load()
          // Only an account that the app reuses stays for the next call, so an account that only
          // linked wallets own is read at each call. An account in place of the session's named
          // one stays for no call, so the next call reads the named account again.
          const preferred =
            !named || account.address.toLowerCase() === named.toLowerCase()
          const address = preferred ? LinkedWallet.reusable(account) : undefined
          read = address ? { address, chainId: chain, session } : undefined
          return account.address
        }
        return load
      }

      return {
        /**
         * Returns the result of the deposit page that `open` opened with `mode: 'redirect'`, on the
         * redirect URI's page, or `undefined` for a URL without one. Without `url`, it reads the
         * page's URL, and removes the result from the address bar. Outside a browser page, such as
         * in a server render or a React Native app, a call without `url` returns `undefined`.
         *
         * @example
         * ```ts
         * const result = accounts.funding.complete()
         * ```
         */
        complete(
          parameters: funding.complete.Parameters = {},
        ): funding.complete.ReturnType {
          return FundingActions.complete(context.config, {
            redirectUri: parameters.redirectUri ?? options.redirectUri,
            url: parameters.url,
          })
        },
        /**
         * Opens the deposit page for the session's Tempo Account, or for `address`, and returns its
         * result, or `undefined` in `redirect` mode. Call it in a user gesture, such as a click,
         * since a popup opens only within one.
         *
         * `address` defaults to the session's account on the instance's chain, else to the account
         * of the session's access key on the call's chain, from `accessKey` or `accessKeys`.
         * Otherwise, after the popup opens, `open` loads the stored session and reads the account
         * on the call's chain with a live access token. It refreshes a token that expires within 30
         * seconds. A third-party app, such as one whose client ID is its origin, reads no account,
         * since Tempo ID returns accounts only to a first-party app. Without an address, it throws
         * {@link AddressRequiredError} with no request. With the session in memory, it throws before
         * any popup. A session that loads from the store after the click loads in a blank popup, to
         * keep the gesture, which closes at the error. A popup that the user closes before the
         * address loads returns `closed`.
         * @throws {AddressRequiredError} For a third-party app without `address`, without the
         *   session's account on the instance's chain, and without an access key on the call's
         *   chain. Sign in with an access key on the chain, or pass `address`.
         * @throws {SignedOutError} When the instance holds no session, or the read of the session's
         *   account returns none, or a sign-out or another user's sign-in completes during the read.
         *   Sign the user in first.
         * @throws {Actions.funding.BlockedError} When the browser blocks the popup, such as for a
         *   call outside a user gesture, or after an `await` in the click handler.
         * @throws {Actions.funding.OriginError} In `frame` or `popup` mode, before the page opens,
         *   when the redirect URI is not on the page's origin.
         * @throws {Actions.funding.PageRequiredError} Outside a browser page, such as on a server,
         *   in a CLI, or in a React Native app, before it reads the account.
         *
         * @example
         * ```ts
         * const result = await accounts.funding.open({ amount: '10', token: 'USDC.e' })
         * ```
         */
        open(
          parameters: funding.open.Parameters = {},
        ): Promise<funding.open.ReturnType> {
          // Outside a page, the action throws `PageRequiredError` before it reads any session.
          const page = typeof document !== 'undefined'
          // A known address opens the page at once. Any other resolves after the action's checks pass
          // and the popup opens, so a popup still opens within the gesture. A session in memory
          // without an address refuses at `resolve`, before the action runs.
          try {
            return FundingActions.open(context.config, {
              address: page
                ? (parameters.address ?? resolve(parameters.chainId))
                : parameters.address,
              amount: parameters.amount,
              chainId: parameters.chainId,
              currency: parameters.currency,
              mode: parameters.mode ?? options.mode,
              redirectUri: parameters.redirectUri ?? options.redirectUri,
              signal: parameters.signal,
              token: parameters.token,
            })
          } catch (error) {
            return Promise.reject(error)
          }
        },
        /**
         * Loads the deposit page of a later `open` in `frame` mode, in a hidden dialog, for the
         * session's Tempo Account, or for `address`. So `open` shows the page at once, without a
         * skeleton. Call it once the user signs in, or when the pointer enters the deposit button.
         * It takes the parameters of `open`, except `mode` and `signal`, and resolves once the
         * frame starts to load.
         *
         * The next `open` of the same deposit page takes the frame: the same address, `amount`,
         * `currency`, `token`, chain, and redirect URI. Each frame serves one `open`. An `open` of
         * another page or in another mode, a `preload` of another page, and a sign-out close the
         * frame. It loads nothing without a session, outside a browser page, and with the plugin's
         * `mode` set to `popup` or `redirect`. It also loads nothing on a page that is not on the
         * redirect URI's origin, and where `open` opens a popup in place of the frame.
         *
         * The frame loads the page as `open` does. So it reads the account, and on Tempo mainnet
         * the universal deposit address, which Tempo ID creates on its first read.
         *
         * @throws {AddressRequiredError} For a third-party app with a session, where `open` throws
         *   it. Sign in with an access key on the chain, or pass `address`.
         *
         * @example
         * ```ts
         * await accounts.funding.preload({ amount: '10' })
         *
         * button.addEventListener('click', () => accounts.funding.open({ amount: '10' }))
         * ```
         */
        async preload(
          parameters: funding.preload.Parameters = {},
        ): Promise<void> {
          if (typeof document === 'undefined') return
          if ((options.mode ?? 'frame') !== 'frame') return
          // Where the action loads no frame, the preload reads no account either: a redirect URI
          // of another origin, and Buy MACH that opens in a popup.
          const chainId = parameters.chainId ?? context.config.chainId
          const redirectUri =
            parameters.redirectUri ??
            options.redirectUri ??
            context.config.redirectUri ??
            `${window.location.origin}/`
          if (new URL(redirectUri).origin !== window.location.origin) return
          if (
            Popup.coinflow({
              amount: parameters.amount,
              chainId,
              token: parameters.token,
            })
          )
            return
          // The deposit page shows only the signed-in user's accounts, so without a session the
          // preload loads nothing, also for an explicit address.
          if (!(await context.session.load().catch(() => undefined))) return
          const found = parameters.address ?? resolve(parameters.chainId)
          // A preload is an optimization, so a failed read of the account loads nothing, and `open`
          // reports the failure. A third-party app without an address throws at `resolve`, before
          // any read.
          const address =
            typeof found === 'string' ? found : await found().catch(() => null)
          if (address === null) return
          // A sign-out that runs, or ran during the reads, discards before this frame exists, so the
          // preload loads nothing. A later sign-out finds the action's entry, which it sets at once.
          if (await context.session.ended()) return
          if (!context.session.get()) return
          await FundingActions.preload(context.config, {
            address,
            amount: parameters.amount,
            chainId: parameters.chainId,
            currency: parameters.currency,
            redirectUri,
            token: parameters.token,
          })
        },
      }
    },
    // The preloaded frame shows the page of the session that loaded it, so a sign-out closes it: at
    // its start here, which runs also when the sign-out rejects, and after one in another tab.
    hooks: {
      afterSignOut(context) {
        FundingActions.discard(context.config)
      },
      beforeSignOut(context) {
        FundingActions.discard(context.config)
      },
    },
    id: 'funding',
  })
}

/** Milliseconds before its expiry at which an access token refreshes before an account read. */
const refreshMargin = 30_000

/**
 * Returns a live access token of `options.session`, refreshed through the instance when it expires
 * within {@link refreshMargin}. A session without a refresh token sends its access token until it
 * expires.
 *
 * @throws {SignedOutError} When the access token expired and cannot refresh, or the refresh returns
 * another user's session, or none.
 */
async function accessToken(
  context: Plugin.Context,
  options: accessToken.Options,
) {
  const { session } = options
  if (Session.guest(session)) throw new GuestSessionError()
  if (Session.local(session)) throw new LocalSessionError()
  if (session.expiresAt - refreshMargin > Date.now()) return session.accessToken
  if (!session.refreshToken) {
    if (session.expiresAt > Date.now()) return session.accessToken
    throw new SignedOutError()
  }

  const refreshed = await Refresh.refresh(context, { margin: refreshMargin })
  if (!Session.same(refreshed, session)) throw new SignedOutError()
  return refreshed.accessToken
}

declare namespace accessToken {
  type Options = {
    /** The session whose access token the read sends. */
    session: Session.Any
  }
}

export declare namespace funding {
  type Options = {
    /**
     * `frame`, `popup`, or `redirect` for every `open`, as `Actions.funding.open` takes it, unless
     * the call passes `mode`. Defaults to `frame`.
     */
    mode?: 'frame' | 'popup' | 'redirect' | undefined
    /**
     * The registered redirect URI that the deposit page returns to, unless the call passes
     * `redirectUri`. Defaults to the instance's `redirectUri`, or the page's origin with `/`.
     */
    redirectUri?: string | undefined
  }

  namespace complete {
    type Parameters = FundingActions.complete.Options
    type ReturnType = FundingActions.complete.ReturnType | undefined
  }

  namespace open {
    type Parameters = Omit<FundingActions.open.Options, 'address'> & {
      /**
       * The Tempo Account that receives the deposit. It must be one of the signed-in user's
       * accounts in the `default` realm, or the page shows that it found no wallet. Defaults to the
       * session's account, else the account of the access key on the deposit's chain. A
       * third-party app without either throws {@link AddressRequiredError}.
       */
      address?: `0x${string}` | undefined
    }
    type ReturnType = FundingActions.open.ReturnType
  }

  namespace preload {
    type Parameters = Omit<FundingActions.preload.Options, 'address'> & {
      /** The Tempo Account that receives the deposit. Defaults as the `address` of `open` does. */
      address?: `0x${string}` | undefined
    }
  }
}
