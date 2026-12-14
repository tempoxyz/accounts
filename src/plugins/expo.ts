/**
 * The preset of an Expo app: the device's secure store for the session, and the redirect sign-in in
 * the system browser.
 * @module
 */
/* istanbul ignore file -- Expo's modules run only in a native app, which only an app drives. */
import * as SecureStore from 'expo-secure-store'
import * as WebBrowser from 'expo-web-browser'
import { AppState } from 'react-native'
import * as KeychainEntry from '../expo/KeychainEntry.js'
import * as RotationJournal from '../expo/RotationJournal.js'
import type * as AccessKey from '../internal/AccessKey.js'
import * as DeviceStore from '../internal/DeviceStore.js'
import * as StoreValue from '../internal/StoreValue.js'
import * as Plugin from '../Plugin.js'
import type * as Store from '../Store.js'
import { redirect } from './redirect.js'

/** The prefix of the session's entries in the secure store. */
const session = DeviceStore.encode('tempo-id:session:')

/** The suffix of the entry that holds the private keys of a session entry's access keys. */
const keys = '__keys.'

/** No encoded store key contains adjacent underscores, so this copy has its own namespace. */
const primary = '__session'
const rotated = DeviceStore.encode(':rotated')
const unanswered = DeviceStore.encode(':unanswered')
const unchecked = DeviceStore.encode(':unchecked')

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
 * entry takes this accessibility, and gives up its private keys, at its first unlocked read.
 *
 * With the `dpop` plugin, pass it the preset's store, `secureStore()`, so the DPoP key stays beside
 * the session. `Accounts.create` throws for a DPoP key that lasts as long as the process beside the
 * preset, since the next launch could not refresh the session.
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

  const store = secureStore()

  return [
    Plugin.from({
      config: () => ({ redirectUri, store }),
      id: 'expo',
      setup(context) {
        if (context.config.store !== store) return
        const resume = () =>
          void context.session.resumeRevocations?.().catch(() => undefined)
        resume()
        AppState.addEventListener('change', (state) => {
          if (state !== 'active') return
          resume()
          // Capture the change under the refresh lock, before reading the protected entries. A
          // sign-out during the read overtakes it. The store already holds the restored material.
          void context.session
            .exclusive(async (hold) => {
              const current = context.session.get()
              if (!current) return
              const pending = [
                current.accessKey,
                ...(current.accessKeys ?? []),
              ].some((entry) => entry?.deviceKey)
              if (!pending) return
              const change = context.session.change({
                hold,
                locked: true,
                stored: true,
                update: true,
              })
              const saved = await context.session.stored()
              if (
                !saved ||
                saved.refreshToken !== current.refreshToken ||
                saved.user?.id !== current.user?.id
              )
                return
              const restored = [
                saved.accessKey,
                ...(saved.accessKeys ?? []),
              ].filter((entry) => entry?.privateKey)
              const fill = (entry: AccessKey.AccessKey) => {
                if (!entry.deviceKey) return entry
                const match = restored.find(
                  (other) =>
                    other?.account === entry.account &&
                    other.chainId === entry.chainId &&
                    other.keyAuthorization.keyId ===
                      entry.keyAuthorization.keyId,
                )
                if (!match?.privateKey) return entry
                const { deviceKey: _, ...data } = entry
                return {
                  ...data,
                  privateKey: match.privateKey,
                } as AccessKey.AccessKey
              }
              const accessKey = current.accessKey && fill(current.accessKey)
              const accessKeys = current.accessKeys?.map(fill)
              if (
                accessKey === current.accessKey &&
                !accessKeys?.some(
                  (entry, i) => entry !== current.accessKeys?.[i],
                )
              )
                return
              await change.commit({
                ...current,
                accessKey,
                accessKeys,
              } as typeof current)
            })
            .catch(() => undefined)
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
 * of each entry on iOS.
 *
 * An app can send a request while the device is locked, such as a sync in the background, and its
 * refresh rotates the refresh token. The keychain refuses each read and write of an entry that only
 * an unlocked device reads, its default. So the session's entry is readable after the first unlock.
 * The private keys of its access keys sign transactions, so they move to an entry with the default.
 */
function keychain() {
  function isSession(key: string) {
    if (!key.startsWith(session) || !key.endsWith('_005d')) return false
    try {
      const tuple: unknown = JSON.parse(
        key
          .slice(session.length)
          .replace(/_([a-f0-9]{4})/g, (_, code: string) =>
            String.fromCharCode(Number.parseInt(code, 16)),
          ),
      )
      return (
        Array.isArray(tuple) &&
        (tuple.length === 3 || tuple.length === 4) &&
        typeof tuple[0] === 'string' &&
        typeof tuple[1] === 'string' &&
        typeof tuple[2] === 'number'
      )
    } catch {
      return false
    }
  }

  function auxiliary(key: string, suffix: string) {
    return key.endsWith(suffix) && isSession(key.slice(0, -suffix.length))
  }

  function references(value: parse.ReturnType) {
    return new Set(
      entries(value).flatMap((entry) =>
        entry.deviceKey && entry.keyAuthorization?.keyId
          ? [entry.keyAuthorization.keyId]
          : [],
      ),
    )
  }

  async function write(
    key: string,
    value: parse.Value,
    previous: parse.ReturnType,
    legacy: boolean,
  ) {
    if (
      value.state?.session?.refreshToken &&
      !previous?.state?.session?.refreshToken
    )
      await Promise.all([
        RotationJournal.initialize(key + rotated),
        RotationJournal.initialize(key + unchecked),
      ])
    const existing = references(previous)
    const added = new Map<string, string>()
    for (const entry of entries(value)) {
      const id = entry.keyAuthorization?.keyId
      if (entry.privateKey !== undefined) {
        if (!id || !/^0x[0-9a-f]+$/i.test(id))
          throw new StoreValue.InvalidValueError()
        if (!existing.has(id)) added.set(id, entry.privateKey)
        entry.deviceKey = true
        delete entry.privateKey
      } else if (!id || !existing.has(id)) delete entry.deviceKey
    }
    const retained = references(value)
    const remove = [
      ...new Set([...(previous?.remove ?? []), ...existing]),
    ].filter((id) => !retained.has(id))
    const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }
    const save = (record: parse.Value) =>
      SecureStore.setItemAsync(key + primary, JSON.stringify(record), options)
    if (legacy) value.legacy = true
    if (remove.length) value.remove = remove

    await KeychainEntry.run({
      ...(added.size
        ? {
            type: 'install.start' as const,
            // Reserve only new IDs. The last session and all its referenced keys remain usable.
            // A reservation with no primary falls back to any legacy copy on restart.
            reserve: () =>
              save({
                ...(previous ?? { fallback: true }),
                remove: [...added.keys()],
              }),
            install: () =>
              finish(
                [...added].map(([id, material]) =>
                  SecureStore.setItemAsync(
                    key + keys + id,
                    JSON.stringify(material),
                  ),
                ),
              ),
          }
        : { type: 'write.start' as const }),
      publish: () => save(value),
      retire: () => clean(key, value),
    })
  }

  // Never release the entry lock on the first refusal while sibling I/O can still mutate a slot.
  async function finish(writes: readonly Promise<void>[]) {
    const results = await Promise.allSettled(writes)
    for (const result of results)
      if (result.status === 'rejected') throw result.reason
  }

  async function clean(key: string, value: parse.Value) {
    if (!value.remove && !value.legacy && !value.fallback) return
    await finish([
      ...(value.remove ?? []).map((id) =>
        SecureStore.deleteItemAsync(key + keys + id),
      ),
      ...(value.legacy
        ? [
            SecureStore.deleteItemAsync(key),
            SecureStore.deleteItemAsync(key + '.keys'),
          ]
        : []),
    ])
    if (value.fallback) return SecureStore.deleteItemAsync(key + primary)
    delete value.remove
    delete value.legacy
    await SecureStore.setItemAsync(key + primary, JSON.stringify(value), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
    })
  }

  async function read(key: string) {
    const text = await SecureStore.getItemAsync(key + primary)
    if (text !== null) {
      const value = parse(text)
      if (!value) throw new StoreValue.InvalidValueError()
      if (value.remove || value.legacy || value.fallback)
        await KeychainEntry.run({
          type: 'cleanup.resume',
          retire: () => clean(key, value),
        })
      if (!value.fallback) return value
    }
    const old = await SecureStore.getItemAsync(key)
    if (old === null) return undefined
    const value = parse(old)
    if (!value) throw new StoreValue.InvalidValueError()
    // The device is unlocked now. Move inline material before returning, rather than waiting
    // until a refresh may already have exchanged the token after the device locked.
    const split = await SecureStore.getItemAsync(key + '.keys')
    if (split !== null) {
      const material = StoreValue.parse(split)
      if (typeof material !== 'object' || !material)
        throw new StoreValue.InvalidValueError()
      for (const entry of entries(value)) {
        const id = entry.keyAuthorization?.keyId
        if (!entry.privateKey && id && id in material) {
          const secret = Reflect.get(material, id)
          if (typeof secret !== 'string' || !/^0x[0-9a-f]+$/i.test(secret))
            throw new StoreValue.InvalidValueError()
          entry.privateKey = secret
        }
      }
    }
    await write(key, value, undefined, true)
    return value
  }

  // Older writers could give an auxiliary entry the primary's accessibility. Bootstrap a new
  // default-protected slot before even reading that legacy value. A crash before deletion retries
  // from the protected copy; a crash before copying retries from the intact old entry.
  async function protectedValue(key: string) {
    const destination = key + '__protected'
    let value = await SecureStore.getItemAsync(destination)
    if (value === null) {
      await SecureStore.setItemAsync(destination, 'null')
      value = 'null'
    }
    if (value === 'null') {
      value = await SecureStore.getItemAsync(key)
      await SecureStore.setItemAsync(destination, value ?? '[]')
    }
    await SecureStore.deleteItemAsync(key)
    return value
  }

  const store: DeviceStore.create.SecureStore = {
    async deleteItemAsync(key) {
      if (auxiliary(key, rotated) || auxiliary(key, unchecked))
        return RotationJournal.removeItem(key)
      if (auxiliary(key, unanswered)) {
        await SecureStore.deleteItemAsync(key)
        return SecureStore.deleteItemAsync(key + '__protected')
      }
      if (!isSession(key)) return SecureStore.deleteItemAsync(key)
      const old = await read(key)
      if (old) await write(key, {}, old, false)
      await SecureStore.deleteItemAsync(key + primary)
    },
    async getItemAsync(key) {
      if (auxiliary(key, rotated) || auxiliary(key, unchecked))
        return RotationJournal.getItem(key)
      if (auxiliary(key, unanswered)) return protectedValue(key)
      if (!isSession(key)) return SecureStore.getItemAsync(key)
      const value = await read(key)
      if (!value) return null
      const ids = [...references(value)]
      if (!ids.length) return JSON.stringify(value)
      const material = new Map(
        await KeychainEntry.run({
          type: 'read.start',
          open: () =>
            Promise.all(
              ids.map(async (id) => {
                const text = await SecureStore.getItemAsync(
                  key + keys + id,
                ).catch(() => null)
                if (text === null) return [id, undefined] as const
                const parsed = StoreValue.parse(text)
                if (
                  typeof parsed !== 'string' ||
                  !/^0x[0-9a-f]+$/i.test(parsed)
                )
                  throw new StoreValue.InvalidValueError()
                return [id, parsed] as const
              }),
            ),
        }),
      )
      for (const entry of entries(value)) {
        if (!entry.deviceKey) continue
        const data = material.get(entry.keyAuthorization?.keyId ?? '')
        if (data) {
          entry.privateKey = data
          delete entry.deviceKey
        }
      }
      return JSON.stringify(value)
    },
    async setItemAsync(key, text) {
      if (auxiliary(key, rotated) || auxiliary(key, unchecked))
        return RotationJournal.setItem(key, text)
      if (auxiliary(key, unanswered)) {
        await SecureStore.setItemAsync(key + '__protected', text)
        return SecureStore.deleteItemAsync(key)
      }
      if (!isSession(key)) return SecureStore.setItemAsync(key, text)
      const value = parse(text)
      if (!value) throw new StoreValue.InvalidValueError()
      // Only the keychain writer can create recovery metadata.
      delete value.fallback
      delete value.legacy
      delete value.remove
      await write(key, value, await read(key), false)
    },
  }
  return store
}

/** Returns the access keys of a session entry's value, which the entry holds by reference. */
function entries(value: parse.ReturnType): parse.Entry[] {
  const current = value?.state?.session
  return [
    current?.accessKey,
    current?.key,
    ...(current?.accessKeys ?? []),
    ...(current?.keys ?? []),
  ].filter((entry) => entry !== undefined)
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
    deviceKey?: true | undefined
    keyAuthorization?: { keyId?: string | undefined } | undefined
    privateKey?: string | undefined
  }
  type ReturnType = Value | undefined
  /** The value of a session entry, with only the fields that the store moves. */
  type Value = {
    fallback?: true
    legacy?: boolean
    remove?: string[]
    state?:
      | {
          session?:
            | {
                refreshToken?: string | undefined
                key?: Entry | undefined
                keys?: Entry[] | undefined
                accessKey?: Entry | undefined
                accessKeys?: Entry[] | undefined
              }
            | undefined
        }
      | undefined
  }
}

/**
 * Returns the store of the `expo` preset, from `accounts/expo`: the device's secure store from
 * `expo-secure-store`. Pass it to the `dpop` plugin, so the DPoP key stays beside the session, and a
 * session that the app restores after a restart refreshes. The store keeps the private key as a
 * JWK, which only the app reads. The store orders writes to each key independently of any name
 * the app holds through `lock`. Every store that the function returns shares the device's secure
 * store, its lock, and its sign-outs with the preset's store. React Native has no `crypto.subtle`,
 * so the app installs a WebCrypto polyfill before it calls `dpop`.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { expo, secureStore } from 'accounts/expo'
 * import { dpop } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({
 *   clientId: 'client_…',
 *   plugins: [
 *     expo({ redirectUri: 'com.example.app:/callback' }),
 *     await dpop({ store: secureStore() }),
 *   ],
 * })
 * ```
 */
export function secureStore(): Store.Store {
  return { ...DeviceStore.create(keychain()), protectedRotations: true }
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
