/**
 * The key pair of a guest account in the instance's store, and the Viem account that signs with it.
 * The guest actions and the `viem` plugin share it, so a client loads none of the guest actions.
 * @module
 */
import { Hex, P256, PublicKey, type WebCryptoP256 } from 'ox'
import { Account } from 'viem/tempo'
import { type Config, SignedOutError } from '../Accounts.js'
import type * as Session from '../Session.js'
import type { Store } from '../Store.js'
import * as DefaultStore from './DefaultStore.js'
import * as IndexedDb from './IndexedDb.js'

/**
 * The guest account's key pair, as the store keeps it: a non-extractable WebCrypto key pair in a
 * store that keeps values as they are, such as IndexedDB, or a P256 private key in a private store
 * of JSON, such as `Store.file`. No store of JSON holds a `CryptoKey`. A store that refuses a
 * `CryptoKey` with a `DataCloneError`, such as `Store.durableObject`, holds a P256 private key too.
 */
export type Key =
  | { keyPair: WebCryptoP256.createKeyPair.ReturnType; type: 'webCrypto' }
  | { privateKey: Hex.Hex; publicKey: PublicKey.PublicKey; type: 'p256' }

/**
 * Returns the Viem account of the guest session `session`, a root account whose key pair signs each
 * transaction, message, and typed data. Each signature reads the key pair from the store, so the
 * session holds no `CryptoKey`. A WebCrypto key pair signs a P256 envelope with `prehash`, since
 * WebCrypto hashes the payload with SHA-256 before it signs.
 *
 * @throws {SignedOutError} At a signature, when the store holds another key pair or none, such as
 *   after `guest.disconnect` in another tab.
 *
 * @example
 * ```ts
 * import { Actions } from 'accounts/internal'
 *
 * const account = Actions.guest.account(accounts.config, { session })
 * ```
 */
export function account(
  auth: Config,
  options: account.Options,
): Account.RootAccount {
  const { session } = options
  const signer = async () => {
    const key = await read(storeOf(auth), { key: keyOf(auth) })
    if (
      !key ||
      PublicKey.toHex(publicKeyOf(key)).toLowerCase() !==
        session.publicKey.toLowerCase()
    )
      throw new SignedOutError()
    return key.type === 'webCrypto'
      ? Account.fromWebCryptoP256(key.keyPair)
      : Account.fromP256(key.privateKey)
  }
  return Account.from({
    keyType: 'p256',
    publicKey: PublicKey.fromHex(session.publicKey),
    sign: async (parameters) => (await signer()).sign(parameters),
  })
}

export declare namespace account {
  type Options = {
    /** The guest session. */
    session: Pick<Session.GuestSession, 'publicKey'>
  }
}

/** Returns the key pair of a stored value. Throws for a value that is no key pair. */
export function decode(value: unknown): Key {
  const stored = value as {
    privateKey?: unknown
    publicKey?: PublicKey.PublicKey | undefined
    type?: unknown
  }
  if (
    typeof CryptoKey !== 'undefined' &&
    stored.privateKey instanceof CryptoKey &&
    stored.publicKey !== undefined &&
    PublicKey.validate(stored.publicKey)
  )
    return {
      keyPair: stored as WebCryptoP256.createKeyPair.ReturnType,
      type: 'webCrypto',
    }
  if (
    stored.type === 'p256' &&
    typeof stored.privateKey === 'string' &&
    Hex.validate(stored.privateKey, { strict: true })
  ) {
    const { privateKey } = stored
    // A private key of another length than 32 bytes, or outside the curve's order, is no key pair.
    // The curve's own error names no fix, so the error of the entry replaces it.
    const publicKey = (() => {
      try {
        return P256.getPublicKey({ privateKey })
      } catch {
        return undefined
      }
    })()
    if (publicKey) return { privateKey, publicKey, type: 'p256' }
  }
  throw new Error(
    'Invalid guest account: its entry of the store holds no key pair. Remove the entry with `guest.disconnect`, then start the guest session again.',
  )
}

/**
 * Returns the store's entry of the guest account. A guest account belongs to one deployment and
 * app. The JSON tuple keeps the entry unique, since an origin and a client ID can both hold a colon.
 */
export function keyOf(auth: Config) {
  return `${IndexedDb.guestKeyPrefix}${JSON.stringify([new URL(auth.url).origin, auth.clientId])}`
}

/** Returns the public key of `key`. */
export function publicKeyOf(key: Key) {
  return key.type === 'webCrypto' ? key.keyPair.publicKey : key.publicKey
}

/**
 * Returns the guest account's key pair from the store, or `undefined` without one. Throws for a
 * value that is no key pair, which the action never replaces.
 */
export async function read(
  store: Store,
  options: read.Options,
): Promise<Key | undefined> {
  const value = await store.getItem(options.key)
  if (value === undefined || value === null) return undefined
  return decode(value)
}

export declare namespace read {
  type Options = {
    /** The store's entry of the guest account. */
    key: string
  }
}

/**
 * Returns the instance's store, which keeps the guest account's key pair: a store that keeps values
 * as they are, or a private store of JSON, such as `Store.file`. Throws without one, and for a store
 * that other parties read, such as `Store.postgres`.
 */
export function storeOf(auth: Config): Store {
  const store = DefaultStore.get(auth.store)
  if (!store)
    throw new Error(
      'Missing `store`: a guest account needs a store that keeps its key pair, such as IndexedDB in a browser. Pass `store` to the instance.',
    )
  if (store.json && !store.private)
    throw new TypeError(
      'Invalid `store`: other parties read it, so it keeps no key pair of a guest account. Use IndexedDB in a browser, or `Store.file`.',
    )
  return store
}
