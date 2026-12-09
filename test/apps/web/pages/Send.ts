/**
 * The send page of the web test app, at `/send/`: an instance with the `viem` plugin alone, which
 * signs in through the default dialog, and sends OUSD with `Actions.token.transferSync` on its Viem
 * client. The page neither follows the session's status nor calls `session.get`, as a page that
 * only sends does, so a session that the page restores at a load stays `pending` until a
 * transaction reads it. "Sign in" and "Send OUSD" show their outcome as `App.tsx`'s controls do.
 * @module
 */
import { Accounts } from 'accounts'
import { viem } from 'accounts/plugins'
import { http, parseUnits } from 'viem'
import { Actions, Addresses } from 'viem/tempo'
import { tempoLocalnet } from 'viem/tempo/chains'
import * as App from '../App.js'

/** Creates the page's instance, and renders its controls. */
export async function start() {
  const accounts = Accounts.create({
    ...(await App.options()),
    plugins: [
      viem({
        chain: tempoLocalnet,
        transport: http(import.meta.env.VITE_TEMPO_RPC_URL),
      }),
    ],
  })

  const recipient = field('Recipient')
  const amount = field('Amount')
  document.body.append(
    control('Sign in', async () =>
      App.describe(await accounts.dialog.signIn()),
    ),
    recipient,
    amount,
    control('Send OUSD', async () => {
      const { receipt } = await Actions.token.transferSync(accounts.viem, {
        amount: parseUnits(amount.value, 6),
        to: recipient.value as `0x${string}`,
        token: Addresses.ousd,
      })
      return { transactionHash: receipt.transactionHash }
    }),
  )
}

/**
 * Returns a control that runs `fn` at a click, and shows what it returned or threw in the
 * `output` of `name`.
 */
function control(name: string, fn: () => Promise<unknown>) {
  const button = document.createElement('button')
  button.textContent = name
  button.type = 'button'
  const output = document.createElement('output')
  output.dataset.action = name
  output.dataset.state = 'idle'
  button.addEventListener('click', () => {
    output.dataset.state = 'pending'
    output.textContent = ''
    // The output shows the failure, so the promise never rejects.
    void Promise.resolve()
      .then(fn)
      .then(
        (value) => settle('fulfilled', value ?? null),
        (error: unknown) =>
          settle(
            'rejected',
            error instanceof Error
              ? { message: error.message, name: error.name }
              : { message: String(error), name: null },
          ),
      )
  })
  const settle = (state: 'fulfilled' | 'rejected', value: unknown) => {
    output.textContent = JSON.stringify(value)
    output.dataset.state = state
  }
  const element = document.createElement('div')
  element.append(button, output)
  return element
}

/** Returns a text field of `label`. */
function field(label: string) {
  const input = document.createElement('input')
  input.setAttribute('aria-label', label)
  return input
}
