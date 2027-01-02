/**
 * The dialog page of the web test app, at `/`: a sign-in in a frame of Tempo ID on the page, with the
 * access key and the mode that each control names. "Sign in" sends the request items of the page's
 * query, each "Sign a message" control signs its message, and each "Pay" control requests a payment
 * to `0x…dEaD` with `accounts.pay`. The page's query sets the plugin's
 * options:
 * `par=1` pushes each request, so the sign-in opens a popup, `par=0` sets `par: false`, whose plugin
 * holds a copy of the instance's configuration, and `preload=0` loads no frame before a sign-in.
 * `loader=1` restores the session with `session.get({ reauthorize: true })` before the first render, as
 * the loader of an app's router does.
 * `payment=preload`, or JSON options, preloads the payment of 150 OUSD right after
 * `Accounts.create`, as an app that preloads at its start does.
 * @module
 */
import { Accounts } from 'accounts'
import { Actions } from 'accounts/internal'
import { Accounts as Lite } from 'accounts/lite'
import { dialog, local } from 'accounts/plugins'
import { react } from 'accounts/react'
import { Addresses } from 'viem/tempo'
import * as App from '../App.js'

/** The fields of each "Pay" control's payment, other than its amount and its mode. */
const payment = {
  memo: 'order-42',
  note: 'Web test app order',
  to: '0x000000000000000000000000000000000000dEaD',
  token: 'ousd',
} as const

/** Creates the page's instance, and renders the page. */
export async function start() {
  const defaultDialog = App.query.get('default') === '1'
  const accounts = Accounts.create({
    ...(await App.options()),
    ...(defaultDialog && App.query.has('par')
      ? { par: App.query.get('par') === '1' }
      : {}),
    plugins: [
      ...(defaultDialog
        ? []
        : [
            dialog({
              ...(App.query.has('par')
                ? { par: App.query.get('par') === '1' }
                : {}),
              ...(App.query.get('preload') === '0' ? { preload: false } : {}),
              ...(App.query.get('preload') === 'visible'
                ? { preload: 'visible' as const }
                : {}),
            }),
          ]),
      ...App.plugins(),
    ],
  })
  // The page shows the status of a failed restore, so the promise never rejects.
  if (App.query.get('loader') === '1')
    void accounts.session.get({ reauthorize: true }).catch(() => undefined)
  // The payment that "Preload the payment of 150 OUSD" preloaded, if any.
  let preloaded: { pay: () => ReturnType<typeof accounts.pay> } | undefined
  // An app that preloads at its start calls `pay.preload` before the stored session loads. The page
  // renders without waiting for it, and the preload never rejects.
  const rawPayment = App.query.get('payment')
  const preloadOptions:
    | { account?: `0x${string}` | undefined; chainId?: number | undefined }
    | undefined =
    rawPayment === 'preload'
      ? {}
      : rawPayment
        ? JSON.parse(rawPayment)
        : undefined
  if (preloadOptions)
    void accounts.pay
      .preload({ ...payment, ...preloadOptions, amount: '150' })
      .then((value) => (preloaded = value))

  const readers: WeakRef<typeof accounts.session.status.get>[] = []
  App.mount(accounts, {
    actions: {
      'Count live readers': () =>
        Promise.resolve(readers.filter((reader) => reader.deref()).length),
      'Create a local account': async () => {
        const peer = Lite.create({
          ...(await App.options()),
          plugins: [local()],
        })
        const { address } = await peer.local.create()
        return { address }
      },
      'Defer the isolated callback': () => {
        const options = {
          redirectUri: new URL('/isolated/', location.origin).href,
          whenVisible: true,
        }
        Actions.dialog.preload(accounts.config, options)
        options.redirectUri = '/callback'
        return Promise.resolve()
      },
      'Disconnect the guest account': async () => {
        const peer = Lite.create({ ...(await App.options()), guest: true })
        await peer.guest.disconnect()
      },
      'Drop instances': async () => {
        const options = await App.options()
        for (let i = 0; i < 20; i++) {
          const peer = Lite.create({ ...options, plugins: [react()] })
          readers.push(new WeakRef(peer.session.status.get))
        }
        return readers.length
      },
      // An access key of the default limit of 100 sends 5 OUSD, and the payment page sends 150.
      'Pay 5 OUSD': () => accounts.pay({ ...payment, amount: '5' }),
      'Pay 150 OUSD': () => accounts.pay({ ...payment, amount: '150' }),
      'Pay 150 OUSD in a popup': () =>
        accounts.pay({ ...payment, amount: '150', mode: 'popup' }),
      // The whole limit, whose fee the limit cannot also pay, so the payment page sends it.
      'Pay 100 OUSD': () => accounts.pay({ ...payment, amount: '100' }),
      'Pay 100 OUSD in a popup': () =>
        accounts.pay({ ...payment, amount: '100', mode: 'popup' }),
      // An amount below 0, which the instance refuses before any page opens.
      'Pay -5 OUSD': () => accounts.pay({ ...payment, amount: '-5' }),
      // The preloaded payment's `pay` sends it, and the next `Pay 150 OUSD` takes its frame too.
      'Pay the preloaded payment': () => {
        if (!preloaded) throw new Error('No payment preloaded.')
        return preloaded.pay()
      },
      // The payment page of 150 OUSD, in a hidden frame.
      'Preload the payment of 150 OUSD': async () => {
        preloaded = await accounts.pay.preload({ ...payment, amount: '150' })
      },
      'Preload a relative callback': () => {
        Actions.dialog.preload(accounts.config, { redirectUri: '/callback' })
        return Promise.resolve()
      },
      'Preload the isolated callback': () => {
        Actions.dialog.preload(accounts.config, {
          redirectUri: new URL('/isolated/', location.origin).href,
        })
        return Promise.resolve()
      },
      'Revoke the access key': () => accounts.dialog.revokeAccessKey(),
      // Second transfers, which a spec starts while the sign-in of a first one shows.
      'Send 11 OUSD': async () => {
        const { receipt } = await accounts.token.transferSync({
          amount: 11_000_000n,
          to: '0x000000000000000000000000000000000000dEaD',
          token: Addresses.ousd,
        })
        return { transactionHash: receipt.transactionHash }
      },
      'Send 20 OUSD': async () => {
        const { receipt } = await accounts.token.transferSync({
          amount: 20_000_000n,
          to: '0x000000000000000000000000000000000000dEaD',
          token: Addresses.ousd,
        })
        return { transactionHash: receipt.transactionHash }
      },
      'Sign a message': () =>
        accounts.dialog.signMessage({ message: App.message() }),
      'Sign a message from a function': () =>
        accounts.dialog.signMessage({ message: App.issue }),
      // A backend's JSON can hold a value that no request parameter takes.
      'Sign a message that is no text': () =>
        accounts.dialog.signMessage({
          message: () => Promise.resolve(Object.create(null) as string),
        }),
      'Sign a message in a popup': () =>
        accounts.dialog.signMessage({ message: App.message(), mode: 'popup' }),
      'Sign in': async () =>
        App.describe(
          await accounts.dialog.signIn({
            ...App.request(),
            ...App.funding(),
            ...App.loginHint(),
          }),
        ),
      'Sign in aborting during funding read': async () => {
        const controller = new AbortController()
        return App.describe(
          await accounts.dialog.signIn({
            accessKey: false,
            funding: {
              get amount() {
                controller.abort(new Error('Aborted during funding read.'))
                return '1'
              },
              token: 'MACH',
            },
            signal: controller.signal,
          }),
        )
      },
      'Sign in in a popup': async () =>
        App.describe(
          await accounts.dialog.signIn({ ...App.loginHint(), mode: 'popup' }),
        ),
      'Sign in in a popup without an access key': async () =>
        App.describe(
          await accounts.dialog.signIn({
            ...App.loginHint(),
            accessKey: false,
            mode: 'popup',
          }),
        ),
      'Sign in with a limit of 5': async () =>
        App.describe(
          await accounts.dialog.signIn({
            accessKey: App.permissions({ limit: '5' }),
          }),
        ),
      'Sign in with a message from a function': async () =>
        App.describe(await accounts.dialog.signIn({ challenge: App.issue })),
      'Sign in with a signal': async () =>
        App.describe(await accounts.dialog.signIn({ signal: App.signal() })),
      'Sign in with a signal and no access key': async () =>
        App.describe(
          await accounts.dialog.signIn({
            accessKey: false,
            signal: App.signal(),
          }),
        ),
      'Sign in with an invalid expiry': async () =>
        App.describe(
          await accounts.dialog.signIn({ accessKey: { expiry: 1.5 } }),
        ),
      'Sign in with duplicate token alias limits': async () =>
        App.describe(
          await accounts.dialog.signIn({
            accessKey: {
              limits: [
                { limit: '10', token: 'MACH' },
                {
                  limit: '10',
                  token: '0x20c000000000000000000000f37de3740adec032',
                },
              ],
            },
          }),
        ),
      'Sign in with a malformed selector': async () =>
        App.describe(
          await accounts.dialog.signIn({
            accessKey: {
              limits: [
                {
                  limit: '10',
                  token: '0x20c0000000000000000000000000000000000000',
                },
              ],
              scopes: [
                {
                  address: '0x20c0000000000000000000000000000000000000',
                  selector: '0xa9059c',
                },
              ],
            },
          }),
        ),
      'Sign in with inherited popup and signal': async () => {
        const signal = App.signal()
        const parameters = Object.create({
          get mode() {
            return 'popup' as const
          },
          get signal() {
            return signal
          },
        }) as Parameters<typeof accounts.dialog.signIn>[0]
        return App.describe(await accounts.dialog.signIn(parameters))
      },
      'Sign in with a scope on pathUSD without its limit': async () =>
        App.describe(
          await accounts.dialog.signIn({
            accessKey: {
              expiry: '1d',
              limits: [{ limit: 10n, token: App.limit.token }],
              scopes: [
                {
                  address: '0x20c0000000000000000000000000000000000000',
                  selector: '0xa9059cbb',
                },
              ],
            },
            mode: 'popup',
          }),
        ),
      'Sign in with signed zero limit': async () =>
        App.describe(
          await accounts.dialog.signIn({
            accessKey: { limits: [{ limit: '-0', token: 'MACH' }] },
          }),
        ),
      'Sign in without an access key': async () =>
        App.describe(await accounts.dialog.signIn({ accessKey: false })),
      'Update the access key to a limit of 50': () =>
        accounts.dialog.updateAccessKey({ limits: [App.limit] }),
    },
  })
}
