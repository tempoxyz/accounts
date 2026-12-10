/**
 * The preset of an Expo app: the device's secure store for the session, and the redirect sign-in in
 * the system browser.
 * @module
 */
/* istanbul ignore file -- Expo's modules run only in a native app, which only an app drives. */
import * as SecureStore from 'expo-secure-store'
import * as WebBrowser from 'expo-web-browser'
import * as DeviceStore from '../internal/DeviceStore.js'
import * as Plugin from '../Plugin.js'
import { redirect } from './redirect.js'

/** The prefix of the session's entries in the secure store. */
const session = DeviceStore.encode('tempo-id:session:')

/** The suffix of the entry that holds the private keys of a session entry's access keys. */
const keys = '.keys'

/**
 * Returns the plugins of an Expo app, from `accounts/expo`. The first sets the instance's `store`,
 * the device's secure store from `expo-secure-store`, and its `redirectUri`, the app's scheme. The
 * second is `redirect`, whose `signIn` opens Tempo ID's pages in the system browser with
 * `expo-web-browser`, and resolves with the session. Options that `Accounts.create` receives win
 * over the preset's.
 *
 * The secure store holds the session, with its keys encoded to the characters that it accepts, and
 * each value as ox's `Json`, which keeps a `bigint`. Every instance on an `expo` preset in the app,
 * also of two presets, shares the device's secure store, and React Native has no Web Locks. So the
 * store's `lock` serializes their session refreshes, and a sign-out of one instance empties the
 * session of the others at once. A sign-in of one instance keeps the sign-out flag that another
 * instance writes during it, so the next sign-in sends `prompt=login`.
 *
 * On iOS, the store writes the session's keychain entry readable after the first unlock of the device. So a
 * request while the device is locked, such as a sync in the background, refreshes the session and
 * saves the rotated refresh token. The private keys of the session's access keys stay in an entry
 * of their own, readable only while the device is unlocked, as every other entry, such as the guest
 * account's private key. While the device is locked, the session reads without them, so it refreshes
 * but signs nothing. An existing entry takes this accessibility, and gives up its private keys, at
 * its next write.
 *
 * The preset has an entry of its own, since it imports Expo modules that only an Expo app installs,
 * so a React Native app without Expo never resolves them. `expo-secure-store`, `expo-web-browser`,
 * and `react-native-get-random-values` are optional peer dependencies of `accounts`, which an Expo
 * app installs. Any React Native app installs `react-native-get-random-values`, since React Native
 * links only the native modules that the app's own `package.json` names.
 *
 * In React Native, `accounts`, `accounts/plugins`, and `accounts/expo` install
 * `crypto.getRandomValues` through `react-native-get-random-values`, before any of their modules
 * loads. Access keys need it, and React Native lacks it. An app that imports `viem` or `ox` before
 * `accounts` imports `react-native-get-random-values` first, since their hash library reads
 * `crypto` once as it loads.
 *
 * @throws {Store.InvalidValueError} From a read of the secure store, for a stored value that holds
 *   no valid JSON, such as after a partial write. Its message names neither the key nor the value,
 *   and it has no `cause`, since the value holds tokens. Match it with
 *   `instanceof Store.InvalidValueError`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { expo } from 'accounts/expo'
 *
 * const accounts = Accounts.create({
 *   clientId: 'client_…',
 *   plugins: [expo({ redirectUri: 'com.example.app:/callback' })],
 * })
 *
 * const session = await accounts.redirect.signIn()
 * ```
 */
export function expo(options: expo.Options) {
  const { ephemeral = true, redirectUri } = options

  const store = DeviceStore.create(keychain())

  return [
    Plugin.from({ config: () => ({ redirectUri, store }), id: 'expo' }),
    redirect({
      // The sheet closes at the redirect URI of the sign-in URL, which a `redirectUri` of
      // `Accounts.create` sets over the preset's.
      async open(url, options) {
        const result = await WebBrowser.openAuthSessionAsync(
          url,
          options.redirectUri,
          { preferEphemeralSession: ephemeral },
        )
        return result.type === 'success' ? result.url : undefined
      },
    }),
  ] as const
}

/**
 * Returns the functions of `expo-secure-store` that the preset's store calls, with the accessibility
 * of each entry on iOS.
 *
 * An app can send a request while the device is locked, such as a sync in the background, and its
 * refresh rotates the refresh token. The keychain refuses each read and write of an entry that only
 * an unlocked device reads, its default. So the session's entry is readable after the first unlock.
 * The private keys of its access keys sign transactions, so they move to an entry with the default.
 */
function keychain(): DeviceStore.create.SecureStore {
  // `expo-secure-store` before 58 keeps an entry's accessibility when it overwrites the entry. So the
  // first write of each session entry in the process deletes the entry first, under the store's
  // write lock of the key, and an entry that an earlier version wrote takes the new accessibility.
  const moved = new Set<string>()
  // The text of the private keys that each session entry's own entry holds, as last read or written.
  // A write of the same private keys while the device is locked, such as of a refresh, then skips the
  // entry, which the keychain refuses.
  const held = new Map<string, string>()

  return {
    async deleteItemAsync(key) {
      await SecureStore.deleteItemAsync(key)
      if (!key.startsWith(session)) return

      await SecureStore.deleteItemAsync(key + keys)
      held.delete(key)
    },
    async getItemAsync(key) {
      const text = await SecureStore.getItemAsync(key)
      if (text === null || !key.startsWith(session)) return text

      const value = parse(text)
      const missing = entries(value).some(
        (entry) => !entry.privateKey && entry.keyAuthorization?.keyId,
      )
      if (!missing) return text

      // While the device is locked, the keychain refuses the entry, so the session reads without its
      // private keys, and still refreshes.
      const stored = await SecureStore.getItemAsync(key + keys).catch(
        () => null,
      )
      if (stored === null) return text

      held.set(key, stored)
      const privateKeys = JSON.parse(stored) as Record<string, string>
      for (const entry of entries(value)) {
        const privateKey = entry.keyAuthorization?.keyId
          ? privateKeys[entry.keyAuthorization.keyId]
          : undefined
        if (!entry.privateKey && privateKey) entry.privateKey = privateKey
      }
      return JSON.stringify(value)
    },
    async setItemAsync(key, text) {
      if (!key.startsWith(session))
        return await SecureStore.setItemAsync(key, text)

      const value = parse(text)
      const privateKeys: Record<string, string> = {}
      for (const entry of entries(value)) {
        const keyId = entry.keyAuthorization?.keyId
        if (!entry.privateKey || !keyId) continue
        privateKeys[keyId] = entry.privateKey
        delete entry.privateKey
      }

      // A session without private keys, such as one read while the device was locked, keeps the
      // entry, so the next read restores them.
      const next = JSON.stringify(privateKeys)
      if (next !== '{}' && held.get(key) !== next) {
        await SecureStore.setItemAsync(key + keys, next)
        held.set(key, next)
      }

      if (!moved.has(key)) {
        await SecureStore.deleteItemAsync(key)
        moved.add(key)
      }

      await SecureStore.setItemAsync(
        key,
        value ? JSON.stringify(value) : text,
        { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK },
      )
    },
  }
}

/** Returns the access keys of a session entry's value, which the entry holds by reference. */
function entries(value: parse.ReturnType): parse.Entry[] {
  const current = value?.state?.session
  return [current?.accessKey, ...(current?.accessKeys ?? [])].filter(
    (entry) => entry !== undefined,
  )
}

/** Returns the value of a session entry's text, or `undefined` for text that holds no JSON object. */
function parse(text: string): parse.ReturnType {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null
      ? (value as parse.Value)
      : undefined
  } catch {
    return undefined
  }
}

declare namespace parse {
  /** An access key of a session, with only the fields that the store moves. */
  type Entry = {
    keyAuthorization?: { keyId?: string | undefined } | undefined
    privateKey?: string | undefined
  }
  type ReturnType = Value | undefined
  /** The value of a session entry, with only the fields that the store moves. */
  type Value = {
    state?:
      | {
          session?:
            | {
                accessKey?: Entry | undefined
                accessKeys?: Entry[] | undefined
              }
            | undefined
        }
      | undefined
  }
}

export declare namespace expo {
  type Options = {
    /**
     * Whether the system browser keeps no cookies on iOS, so each sign-in asks again, and a
     * sign-out in the app leaves no Tempo ID session behind. Defaults to `true`.
     */
    ephemeral?: boolean | undefined
    /**
     * The app's redirect URI on its custom scheme, such as `myapp:/callback`, which the app's
     * registration lists.
     */
    redirectUri: string
  }
}
