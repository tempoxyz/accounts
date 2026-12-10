/**
 * The preset of an Expo app: the device's secure store for the session, and the redirect sign-in in
 * the system browser.
 * @module
 */
/* istanbul ignore file -- Expo's modules run only in a native app, which only an app drives. */
import * as SecureStore from 'expo-secure-store'
import * as WebBrowser from 'expo-web-browser'
import type { Hex } from 'ox'
import { AppState } from 'react-native'
import type * as AccessKey from '../internal/AccessKey.js'
import * as AccessKeyMeta from '../internal/AccessKeyMeta.js'
import * as DeviceStore from '../internal/DeviceStore.js'
import * as StoreValue from '../internal/StoreValue.js'
import * as Plugin from '../Plugin.js'
import type * as Session from '../Session.js'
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
 * but signs nothing. When the app comes to the foreground, through `AppState` of `react-native`,
 * the session takes them again. A revocation removes a private key from the entry too. An existing
 * entry takes this accessibility, and gives up its private keys, at its next write.
 *
 * The preset has an entry of its own, since it imports Expo modules that only an Expo app installs,
 * so a React Native app without Expo never resolves them. `expo-secure-store`, `expo-web-browser`,
 * `react-native`, and `react-native-get-random-values` are optional peer dependencies of
 * `accounts`, which an Expo app installs. Any React Native app installs `react-native-get-random-values`, since React Native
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

  const device = keychain()
  const store = DeviceStore.create(device.store)

  return [
    Plugin.from({
      config: () => ({ redirectUri, store }),
      id: 'expo',
      setup(context) {
        // An app that a sync launched while the device was locked holds its session without the
        // private keys of its access keys. The app comes to the foreground only on an unlocked
        // device, so the session takes them then.
        AppState.addEventListener('change', (state) => {
          if (state !== 'active') return
          // A listener returns nothing to await. While the keychain refuses the entry, `unlock`
          // keeps it omitted, so the next activation reads it again.
          void (async () => {
            const privateKeys = await device.unlock()
            const current = context.session.get()
            if (!privateKeys || !current) return
            await context.session
              .change({ update: true })
              .commit(attach(current, privateKeys))
          })().catch(() => undefined)
        })
      },
    }),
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
 * of each entry on iOS, and `unlock`, which reads the private keys that a locked read omitted.
 *
 * An app can send a request while the device is locked, such as a sync in the background, and its
 * refresh rotates the refresh token. The keychain refuses each read and write of an entry that only
 * an unlocked device reads, its default. So the session's entry is readable after the first unlock.
 * The private keys of its access keys sign transactions, so they move to an entry with the default.
 */
function keychain() {
  // `expo-secure-store` before 58 keeps an entry's accessibility when it overwrites the entry. So the
  // first write of each session entry in the process deletes the entry first, under the store's
  // write lock of the key, and an entry that an earlier version wrote takes the new accessibility.
  const moved = new Set<string>()
  // The text of the private keys that each session entry's own entry holds, as last read or written.
  // A write of the same private keys while the device is locked, such as of a refresh, then skips the
  // entry, which the keychain refuses.
  const held = new Map<string, string>()
  // The session entries whose entry of private keys the keychain refused at the last read, since the
  // device was locked. A write keeps that entry, since the session holds none of its private keys.
  const omitted = new Set<string>()

  const store: DeviceStore.create.SecureStore = {
    async deleteItemAsync(key) {
      await SecureStore.deleteItemAsync(key)
      if (!key.startsWith(session)) return

      await SecureStore.deleteItemAsync(key + keys)
      held.delete(key)
      omitted.delete(key)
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
      const stored = await SecureStore.getItemAsync(key + keys).then(
        (stored) => {
          omitted.delete(key)
          return stored
        },
        () => {
          omitted.add(key)
          return null
        },
      )
      if (stored === null) return text

      const privateKeys = parseKeys(stored)
      held.set(key, stored)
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

      // A readable entry holds exactly the session's private keys, so a revocation, which drops a
      // private key, removes it from the entry too. A session read while the device was locked holds
      // none of them, so it keeps the entry, and `unlock` reads it.
      const next = JSON.stringify(privateKeys)
      if (!omitted.has(key) && held.get(key) !== next) {
        if (next === '{}') await SecureStore.deleteItemAsync(key + keys)
        else await SecureStore.setItemAsync(key + keys, next)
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

  /**
   * Reads the entry of private keys of each session entry that a locked read omitted, and returns
   * the private keys by the ID of their access key. Returns `undefined` while the keychain refuses
   * the entries, and for no omitted entry.
   */
  async function unlock(): Promise<Record<string, Hex.Hex> | undefined> {
    let result: Record<string, Hex.Hex> | undefined
    for (const key of omitted) {
      const stored = await SecureStore.getItemAsync(key + keys).catch(
        () => undefined,
      )
      if (stored === undefined) continue

      omitted.delete(key)
      if (stored === null) continue

      held.set(key, stored)
      result = { ...result, ...parseKeys(stored) }
    }
    return result
  }

  return { store, unlock }
}

/** Returns `session` with the private keys of its access keys from `privateKeys`, by the ID of each access key. */
function attach(
  session: Session.Any,
  privateKeys: Record<string, Hex.Hex>,
): Session.Any {
  const fill = (entry: AccessKey.AccessKey): AccessKey.AccessKey => {
    const privateKey = privateKeys[entry.keyAuthorization.keyId]
    if (AccessKeyMeta.held(entry) || !privateKey) return entry
    const { account, chainId, keyAuthorization, lifetime } = entry
    return {
      account,
      chainId,
      keyAuthorization,
      lifetime,
      privateKey,
    }
  }
  return {
    ...session,
    accessKey: session.accessKey && fill(session.accessKey),
    accessKeys: session.accessKeys?.map(fill),
  } as Session.Any
}

/** Returns the access keys of a session entry's value, which the entry holds by reference. */
function entries(value: parse.ReturnType): parse.Entry[] {
  const current = value?.state?.session
  return [current?.accessKey, ...(current?.accessKeys ?? [])].filter(
    (entry) => entry !== undefined,
  )
}

/**
 * Returns the private keys of an entry of private keys, by the ID of each access key. Throws
 * {@link StoreValue.InvalidValueError}, which quotes none of `text`, for text that holds no JSON
 * object, since the text holds private keys.
 */
function parseKeys(text: string): Record<string, Hex.Hex> {
  const value = (() => {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  })()
  if (typeof value !== 'object' || value === null)
    throw new StoreValue.InvalidValueError()
  return value as Record<string, Hex.Hex>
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
