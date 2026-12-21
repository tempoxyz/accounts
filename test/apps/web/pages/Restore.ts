/**
 * The restore page of the web test app, at `/restore/`: an instance without the `react` plugin, which
 * signs in through the dialog. After the store's first read, the page restores its session with
 * `session.get` and a function `reauthorize`, which authorizes the browser's Tempo ID session through
 * `authorize` with `passkey: 'skip'`, as an app whose query starts the restore after its first
 * render does. The page shows the instance's status in `#status`. With `restore=0`, the page only follows the status, as a
 * router guard does, and calls no `session.get`. With `restore=dialog`, the page restores its session with
 * `dialog.session` alone, as a page without `react` does, and shows the user's email or `null` in
 * `#session`. With `default=1`, the instance receives the default dialog, with no sign-in plugin.
 * @module
 */
import { Accounts } from 'accounts'
import { dialog, email, passkey, redirect } from 'accounts/plugins'
import * as App from '../App.js'

/** Creates the page's instance, shows its status, and restores its session. */
export async function start() {
  const options = await App.options()
  const accounts =
    App.query.get('default') === '1'
      ? Accounts.create(options)
      : Accounts.create({
          ...options,
          plugins: [dialog(), email(), passkey(), redirect()],
        })

  const status = document.createElement('output')
  status.id = 'status'
  document.body.append(status)
  const show = () => {
    status.textContent = accounts.session.status.get().status
  }
  show()
  accounts.session.status.subscribe(show)

  if (App.query.get('restore') === '0') return

  if (App.query.get('restore') === 'dialog') {
    const restored = await accounts.dialog.session()
    const session = document.createElement('output')
    session.id = 'session'
    session.textContent = restored ? restored.user.email : 'null'
    document.body.append(session)
    return
  }

  // The store's first read ends before the restore starts, so the page shows `signedOut` first.
  await accounts.session.get()
  await accounts.session.get({
    // A restore runs no passkey prompt, as the instance's own restore does.
    reauthorize: async () =>
      (await accounts.authorize({ passkey: 'skip' })) ?? undefined,
  })
}
