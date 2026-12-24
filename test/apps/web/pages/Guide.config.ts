/**
 * The instance of the guide page, which the guide's component imports as `./tempo.config.js`.
 * @module
 */
import { Accounts } from 'accounts'
import * as App from '../App.js'

/** The page's instance, with the default dialog. */
export const accounts = Accounts.create({
  ...(await App.options()),
  plugins: [...App.plugins()],
})
