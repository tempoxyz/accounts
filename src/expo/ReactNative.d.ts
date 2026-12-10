/**
 * The member of `react-native` that the `expo` preset uses: `AppState`, whose change to `active`
 * restores the private keys of the session's access keys. `tsconfig.json` resolves `react-native`
 * to this module, since the types of `react-native` replace the global `fetch` of the DOM. An app
 * resolves the package itself.
 * @module
 */

/** The state of the app: `active` in the foreground, else `background` or `inactive`. */
export declare const AppState: {
  /** Calls `listener` at each change of the state. Returns the subscription, whose `remove` ends it. */
  addEventListener(
    type: 'change',
    listener: (
      state: 'active' | 'background' | 'extension' | 'inactive' | 'unknown',
    ) => void,
  ): { remove(): void }
}
