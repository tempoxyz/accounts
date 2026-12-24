/**
 * The guide page of the web test app, at `/guide/`: the `Authorize` component that the "Authorize
 * access keys" guide shows for a first-party app, beside the shared controls. The app's Vite
 * configuration reads the component from the guide, so a spec runs the snippet as an app that copies
 * it does. The component's `tempo.config.js` is `Guide.config.ts`, on the suite's Tempo ID and node.
 * @module
 */
import { createRoot } from 'react-dom/client'
import { Authorize } from 'virtual:guide/Authorize.tsx'
import * as App from '../App.js'
import { accounts } from './Guide.config.js'

/** Renders the page, and the guide's component below it. */
export function start() {
  App.mount(accounts, {
    actions: {
      'Sign in with a limit of 5': async () =>
        App.describe(
          await accounts.dialog.signIn({
            accessKey: App.permissions({ limit: '5' }),
          }),
        ),
    },
  })
  createRoot(document.body.appendChild(document.createElement('div'))).render(
    <Authorize />,
  )
}
