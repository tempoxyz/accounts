/**
 * The plugin of a DPoP key (RFC 9449), which binds an instance's tokens, and which a store keeps
 * across page loads, so a restored session refreshes.
 * @module
 */
import * as DefaultStore from '../internal/DefaultStore.js'
import * as Dpop from '../internal/Dpop.js'
import * as IndexedDb from '../internal/IndexedDb.js'
import * as StoreValue from '../internal/StoreValue.js'
import * as Plugin from '../Plugin.js'
import type { Store } from '../Store.js'

/** Runs `fn` while no other context on the store creates its DPoP key. */
type Lock = <value>(fn: () => Promise<value>) => Promise<value>

/** The marker of a store read that rejected. */
const failed = Symbol('failed')

/** The entry of the store that holds the DPoP key. */
const key = IndexedDb.dpopKey

/**
 * Resolves with the plugin of a DPoP key, which sets the instance's `dpop`, so Tempo ID binds the
 * tokens of each sign-in to the DPoP key. The plugin adds no namespace. The factory is async, since
 * WebCrypto generates a DPoP key asynchronously, and a plugin's `config` returns synchronously.
 *
 * The factory reads the DPoP key from `store`, under `tempo-id:dpop`. If the entry holds none, it
 * creates a DPoP key, whose private key cannot be exported, and writes it there. The tokens refresh
 * only with the DPoP key that bound them, so the DPoP key stays as long as the session. In a
 * browser, `store` defaults to IndexedDB, the instance's default store, which keeps the
 * non-extractable private key as it is. Outside a browser without `store`, each call creates a new
 * DPoP key, which lasts as long as the process. `Accounts.create` throws for such a DPoP key beside
 * a store that keeps the session across runs, such as `Store.file`, the default file of a `cli:`
 * client ID, or the secure store of the `expo` preset, since the next run could not refresh the
 * session. Pass that store to the plugin, such as `secureStore()` from `accounts/expo`.
 *
 * An entry that holds no DPoP key, such as one that a store serialized, is replaced by a new DPoP
 * key, and a session that the old one bound cannot refresh. Outside a browser, a `private` store, or a
 * `local` store that is `durable`, such as `Store.file` or `Store.durableObject`, keeps the private
 * key as a JWK, as it keeps the session's refresh token and access keys. The first call writes it
 * once.
 * Each later call imports it as non-extractable, so the next run of a CLI, or the next start of a
 * Durable Object, refreshes its session. A store of the process, such as `Store.memory`, keeps no
 * private key. A shared store, such as
 * `Store.postgres` or `Store.redis`, keeps no private key, so each call creates a new DPoP key and
 * sends the store no query. `Accounts.create` throws for that DPoP key beside a shared store. Set the
 * instance's `dpop` there to a DPoP key that each run loads, such as with `Dpop.fromJwk`. In a browser, the factory keeps no private key in a form that a script can read.
 *
 * The factory never rejects for its store or its lock, so an app that awaits it at load still loads.
 * Outside a browser, if a store that keeps the DPoP key rejects the read, such as the secure store of
 * a locked device, the instance reads the DPoP key again with the session, or at the first token
 * request. If the store still refuses it at a token request, the DPoP key lasts as long as the
 * process.
 * A page that refuses the lock, such as one without site storage, reads the store without it. If the
 * store of a page rejects the read, such as a closed IndexedDB, the factory creates a DPoP key for
 * the page, and writes nothing over the stored one. If the store rejects the write, such as on a full
 * quota, the new DPoP key lasts for the page only.
 *
 * A call that finds a stored DPoP key takes no lock, so a page's load never waits for another tab's.
 * Concurrent calls that find none read and write the entry under one lock, so a first load in each
 * returns one DPoP key: the `lock` of a store that keeps the DPoP key, which spans the processes of
 * `Store.file`, such as two first runs of a CLI, or the instances of a Durable Object with
 * `Store.durableObject`, and otherwise Web Locks, which span the tabs of a browser and one
 * process outside it. Without either, concurrent first calls can each create a DPoP key, and only
 * the last write stays. A sign-in of the other call then binds tokens that the next run cannot
 * refresh, and the user signs in again.
 *
 * The `dpop` that `Accounts.create` receives wins over the plugin's.
 *
 * @throws {TypeError} In a runtime without `crypto.subtle`, such as React Native, before any read or
 *   write of `store`. Create the instance without the plugin there, so Tempo ID issues Bearer tokens.
 * @throws {TypeError} For a `store` that keeps the DPoP key, a `private` one or a `local` and
 *   `durable` one, in a runtime without a global `CryptoKey`, such as under
 *   a WebCrypto polyfill that defines none, before any read or write of `store`. The plugin restores
 *   no stored DPoP key there.
 *
 * @example
 * ```ts
 * import { Accounts } from 'accounts'
 * import { dpop } from 'accounts/plugins'
 * import { react } from 'accounts/react'
 *
 * const accounts = Accounts.create({ plugins: [await dpop(), react()] })
 * ```
 */
export async function dpop(options: dpop.Options = {}) {
  Dpop.supported()
  const store = DefaultStore.get(options.store)
  // A stored DPoP key passes only as an instance of `CryptoKey`. Without the global, a store that
  // keeps the DPoP key could write the key as `{}`, and each launch would bind a new key that no
  // restored session refreshes. Another store, or none, keeps no DPoP key, so its DPoP key lasts as
  // long as the process.
  if (keeps(store) && typeof CryptoKey === 'undefined')
    throw new TypeError(
      'Invalid DPoP key: the runtime has no global `CryptoKey`, which identifies a stored DPoP key. Install a WebCrypto polyfill that defines it, or create the instance without `dpop`.',
    )
  const locks = (globalThis.navigator as { locks?: LockManager } | undefined)
    ?.locks

  const value = await (async () => {
    // A shared JSON store, such as `Store.postgres`, keeps no `CryptoKey` and no private JWK, so it
    // holds no DPoP key, and the factory sends it no query.
    if (!store || (store.json && !keeps(store)))
      return Dpop.from({ ...(await Dpop.create()), lifetime: 'process' })
    const load = async () => {
      // A refused read, such as of a closed IndexedDB, keeps the stored DPoP key, so the factory
      // writes no new one over it. Outside a browser, the DPoP key of a store that keeps one loads
      // once the store answers, since the session that it bound restores then too.
      const restored = await read(store)
      if (restored === failed)
        return keeps(store) && typeof indexedDB === 'undefined'
          ? await unread(store, { lock })
          : await Dpop.create()
      if (restored) return restored

      // Outside a browser, a store that keeps the DPoP key receives the JWK pair at once: JSON has
      // no form of a `CryptoKey`, as in `Store.file`, and a Durable Object's storage refuses one.
      // Only its user reads the file, and only the object reads its storage, so each keeps the
      // private key beside the refresh token, and the next run, or the next start of the object,
      // refreshes the tokens that the DPoP key bound. The factory thus generates one DPoP key, and
      // writes it once.
      if (keeps(store) && typeof indexedDB === 'undefined')
        return await exported(store)

      // A shared store, such as a database, keeps no private key, since one read of it would then
      // yield both the token and its proof. A store of the process, such as `Store.memory`, keeps no
      // DPoP key across runs, so it keeps no private key either. A page keeps no private key in a
      // form that a script can read. A refused write, such as on a full quota, leaves a DPoP key for
      // the page only, so the app still loads.
      const created = await Dpop.create()
      await store.setItem(key, created).catch(() => undefined)
      return created
    }
    // The lock's name is no entry of the store, so a store that locks each entry never waits for
    // the lock that its caller holds. The `lock` of a `private` store spans its processes, such as
    // the lock file of `Store.file`, so two first runs of a CLI keep one DPoP key. The `lock` of
    // `Store.durableObject` spans the instances in the object, which has no Web Locks. A shared
    // store keeps no DPoP key, so its lock only adds rounds. A refused lock reads the store without it.
    const lock = ((): Lock | undefined => {
      const name = `${key}:exclusive`
      // The store's `lock` runs with the store as its receiver, as its other members do. A `lock`
      // that throws before it returns a promise rejects here, so the `catch` below runs `load`.
      if (keeps(store) && store.lock)
        return async (fn) => await store.lock!(name, fn)
      if (locks) return async (fn) => await locks.request(name, fn)
      return undefined
    })()
    if (!lock) return await load()
    // A stored DPoP key never changes, so a later call, such as each load of a page or each run of
    // a CLI, reads it without the lock, and never waits for another context's first load. Only a
    // call that finds no DPoP key takes the lock, and reads again there. A read that throws before
    // it returns a promise takes the lock too, whose `load` reads again.
    const restored = await read(store).catch((): typeof failed => failed)
    if (restored !== failed && restored) return restored
    // A page without site storage, such as an opaque origin, refuses the lock before `load` runs.
    return await lock(load).catch(() => load())
  })()

  // Outside a browser, only a store that keeps the DPoP key, such as `Store.file` or
  // `Store.durableObject`, keeps it across runs. Another store, such as `Store.memory`, or none,
  // keeps it as long as the process, so `Accounts.create` refuses it beside a store that keeps the
  // session across runs. A key beside a shared store is already marked, since that store keeps it in
  // no runtime.
  const kept =
    value.lifetime || keeps(store) || typeof indexedDB !== 'undefined'
  const dpop = kept ? value : Dpop.from({ ...value, lifetime: 'process' })

  return Plugin.from({ config: () => ({ dpop }), id: 'dpop' })
}

export declare namespace dpop {
  type Options = {
    /**
     * Where the DPoP key stays across loads, under `tempo-id:dpop`. Pass the instance's `store` to
     * keep the DPoP key beside the session, such as `Store.file()` for a CLI, the
     * `Store.durableObject` of a Durable Object, or `secureStore()` from `accounts/expo` for an
     * Expo app. Defaults to IndexedDB in
     * a browser. Outside a browser, absent or a store that is neither `private` nor `local` and
     * `durable`, such as `Store.memory()`, the DPoP key lasts as long as the process, which `Accounts.create` refuses
     * beside a store that keeps the session across runs, such as the default file of a `cli:` client ID
     * or `Store.postgres`.
     */
    store?: Store | undefined
  }
}

/**
 * Returns whether `store` keeps the DPoP key across runs outside a browser: a `private` store, such
 * as `Store.file`, or a `local` store that is `durable`, such as `Store.durableObject`. Only one
 * user or one Durable Object reads such a store, so it can keep the private key as a JWK.
 */
function keeps(store: Store | undefined): boolean {
  return !!(store?.private || (store?.local && store.durable))
}

/**
 * Resolves with the DPoP key that `store` holds, or `undefined` if its entry holds none. Only a
 * store that {@link keeps} the DPoP key keeps it as a JWK pair. Resolves with `failed` if the store rejects the
 * read. Rejects if `getItem` throws before it returns a promise, so the lock's `catch` runs `load`
 * again.
 */
async function read(
  store: Store,
): Promise<Dpop.Dpop | typeof failed | undefined> {
  const stored = await store.getItem(key).catch(() => failed)
  if (stored === failed) return failed
  return await parse(store, { stored })
}

/** Resolves with the DPoP key of the entry `stored` of `store`, or `undefined` if it holds none. */
async function parse(
  store: Store,
  options: { stored: unknown },
): Promise<Dpop.Dpop | undefined> {
  const { stored } = options
  if (await valid(stored)) return Dpop.from(stored as Dpop.Dpop)
  if (!keeps(store)) return undefined
  return await imported(stored)
}

/**
 * Creates the DPoP key of a store that keeps one and refused its read. Its `load` reads the store
 * again, and replaces the DPoP key with the stored one, or with a new one that the store keeps. A
 * session that the stored one bound thus refreshes once the store answers, and no token binds to a
 * DPoP key that the next run cannot read. Overlapping calls of `load` share one read.
 */
async function unread(
  store: Store,
  options: { lock: Lock | undefined },
): Promise<Dpop.Dpop> {
  const { lock } = options
  const load = async () => {
    // An entry without valid JSON, such as after a partial write, fails at each read, so a new DPoP
    // key replaces it.
    const stored = await store.getItem(key).catch((error: unknown) => {
      if (error instanceof StoreValue.InvalidValueError) return undefined
      throw error
    })
    const { jwk, privateKey } =
      (await parse(store, { stored })) ?? (await exported(store))
    Object.assign(dpop, { jwk, load: undefined, privateKey })
  }
  // Only a lock that rejects before it runs `load` leaves the read without it, so no refused read
  // repeats, and no write runs beside the lock's holder.
  const run = async () => {
    if (!lock) return await load()
    let started = false
    await lock(async () => {
      started = true
      await load()
    }).catch(async (error: unknown) => {
      if (started) throw error
      await load()
    })
  }
  let loading: Promise<void> | undefined
  const dpop = Dpop.from({
    ...(await Dpop.create()),
    load() {
      loading ??= run().finally(() => {
        loading = undefined
      })
      return loading
    },
  })
  return dpop
}

/**
 * Returns whether `value` is a DPoP key: a P-256 public JWK with no other members, and the
 * non-extractable private ECDSA P-256 `CryptoKey` of the same key pair. A signature of the private
 * key that the JWK verifies proves the pair, so a proof of the DPoP key verifies against the JWK
 * that it carries.
 */
async function valid(value: unknown): Promise<boolean> {
  if (!record(value) || !record(value.jwk)) return false
  const { jwk, privateKey } = value
  // A stored key holds only the public members of its JWK, beside a key that the page cannot export.
  const shaped =
    Object.keys(jwk).sort().join() === 'crv,kty,x,y' &&
    jwk.crv === 'P-256' &&
    jwk.kty === 'EC' &&
    typeof jwk.x === 'string' &&
    typeof jwk.y === 'string' &&
    typeof CryptoKey !== 'undefined' &&
    privateKey instanceof CryptoKey &&
    privateKey.algorithm.name === 'ECDSA' &&
    (privateKey.algorithm as EcKeyAlgorithm).namedCurve === 'P-256' &&
    privateKey.type === 'private' &&
    !privateKey.extractable &&
    privateKey.usages.includes('sign')
  if (!shaped) return false

  const algorithm = { hash: 'SHA-256', name: 'ECDSA', namedCurve: 'P-256' }
  const publicJwk: JsonWebKey = {
    crv: 'P-256',
    kty: 'EC',
    x: jwk.x as string,
    y: jwk.y as string,
  }
  const data = crypto.getRandomValues(new Uint8Array(32))
  try {
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      publicJwk,
      algorithm,
      false,
      ['verify'],
    )
    const signature = await crypto.subtle.sign(algorithm, privateKey, data)
    return await crypto.subtle.verify(algorithm, publicKey, signature, data)
  } catch {
    // A JWK whose coordinates are no point of the curve fails the import.
    return false
  }
}

/**
 * Creates a DPoP key whose private key the store keeps as a JWK, and resolves with the DPoP key of
 * a non-extractable import of it. If the store refuses the JWK too, the DPoP key lasts for the
 * process only.
 */
async function exported(store: Store): Promise<Dpop.Dpop> {
  const created = await Dpop.create({ extractable: true })
  const { crv, d, kty, x, y } = await crypto.subtle.exportKey(
    'jwk',
    created.privateKey,
  )

  const value = { jwk: created.jwk, privateJwk: { crv, d, kty, x, y } }
  await store.setItem(key, value).catch(() => undefined)

  return (await imported(value))!
}

/**
 * Returns the DPoP key of a stored JWK pair, which {@link exported} writes: the public JWK, and the
 * private JWK of the same key pair, imported as non-extractable. Returns `undefined` for any other
 * value, or for a pair that is no DPoP key.
 */
async function imported(value: unknown): Promise<Dpop.Dpop | undefined> {
  if (!record(value) || !record(value.privateJwk)) return undefined
  const { crv, d, kty, x, y } = value.privateJwk
  if ([crv, d, kty, x, y].some((member) => typeof member !== 'string'))
    return undefined

  const privateKey = await crypto.subtle
    .importKey(
      'jwk',
      { crv, d, kty, x, y } as JsonWebKey,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    )
    .catch(() => undefined)
  if (!privateKey) return undefined

  const dpop = { jwk: value.jwk, privateKey }
  if (!(await valid(dpop))) return undefined

  return Dpop.from(dpop as Dpop.Dpop)
}

/** Returns whether `value` is an object, whose properties a guard reads. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
