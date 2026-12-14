/**
 * The Expo rotation journal. A locked device can record a send and seal its successor, but only
 * an unlocked device can open the historical token for revocation.
 * @module
 */
import { box, generateKeyPair, openBox } from '@stablelib/nacl'
import * as SecureStore from 'expo-secure-store'
import { Bytes, Hash, Hex } from 'ox'
import * as Lock from '../internal/Lock.js'
import type { Rotation } from '../internal/Session.js'
import * as StoreValue from '../internal/StoreValue.js'

type Envelope = { ciphertext: Hex.Hex; nonce: Hex.Hex; publicKey: Hex.Hex }
type Entry = Omit<Rotation, 'to'> & { envelope?: Envelope | undefined }
type Journal = {
  entries: readonly Entry[]
  legacy?: true
  publicKey: Hex.Hex
}

// Initializing the journal from a session migration and writing it from a refresh use different
// store keys. Every preset on the device shares this lock.
const lock = Lock.create()
const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }
const digestPattern = /^0x[0-9a-f]{64}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

function digest(token: string) {
  return Hash.sha256(Bytes.fromString(token), { as: 'Hex' })
}

function encode(values: unknown, journal: Journal): readonly Entry[] {
  if (!Array.isArray(values)) throw new StoreValue.InvalidValueError()
  return values.map((value: Rotation) => {
    // Only known non-credential fields may enter the readable index. Never spread store input.
    if (
      !value ||
      typeof value.from !== 'string' ||
      !digestPattern.test(value.from) ||
      !Number.isFinite(value.at)
    )
      throw new StoreValue.InvalidValueError()
    const entry = {
      at: value.at,
      ...(typeof value.deferred === 'string' &&
      (digestPattern.test(value.deferred) || value.deferred === 'signedOut')
        ? { deferred: value.deferred }
        : {}),
      ...(Number.isFinite(value.expiresAt)
        ? { expiresAt: value.expiresAt }
        : {}),
      from: value.from,
      ...(typeof value.id === 'string' &&
      (uuid.test(value.id) || /^0x[0-9a-f]{32}$/.test(value.id))
        ? { id: value.id }
        : {}),
      ...(Number.isFinite(value.sentAt) ? { sentAt: value.sentAt } : {}),
      ...(value.truncated === true ? { truncated: true } : {}),
    }
    if (value.to !== undefined && typeof value.to !== 'string')
      throw new StoreValue.InvalidValueError()
    const toDigest = value.to ? digest(value.to) : value.toDigest
    if (toDigest === undefined) return entry
    const previous = journal.entries.find(
      (other) => other.from === entry.from && other.toDigest === toDigest,
    )
    if (previous?.envelope)
      return { ...entry, envelope: previous.envelope, toDigest }
    if (!value.to) throw new StoreValue.InvalidValueError()
    const ephemeral = generateKeyPair()
    const nonce = Bytes.random(24)
    const ciphertext = box(
      Bytes.fromHex(journal.publicKey),
      ephemeral.secretKey,
      nonce,
      Bytes.fromString(value.to),
    )
    return {
      ...entry,
      envelope: {
        ciphertext: Hex.fromBytes(ciphertext),
        nonce: Hex.fromBytes(nonce),
        publicKey: Hex.fromBytes(ephemeral.publicKey),
      },
      toDigest,
    }
  })
}

async function save(key: string, journal: Journal) {
  await SecureStore.setItemAsync(
    key + '__journal',
    JSON.stringify(journal),
    options,
  )
}

async function read(key: string): Promise<Journal | undefined> {
  const text = await SecureStore.getItemAsync(key + '__journal')
  if (text === null) return undefined
  const journal = StoreValue.parse(text) as Journal
  if (
    !journal ||
    !Array.isArray(journal.entries) ||
    !digestPattern.test(journal.publicKey)
  )
    throw new StoreValue.InvalidValueError()
  if (journal.legacy) {
    await SecureStore.deleteItemAsync(key)
    delete journal.legacy
    await save(key, journal)
  }
  return journal
}

async function create(key: string) {
  // If the legacy credential-bearing history is inaccessible, stop before dispatch. Never treat
  // a denied read as an empty journal or publish a partially migrated index.
  const pair = generateKeyPair()
  const journal: Journal = {
    entries: [],
    publicKey: Hex.fromBytes(pair.publicKey),
  }
  await SecureStore.setItemAsync(
    key + '__secret',
    Hex.fromBytes(pair.secretKey),
  )
  const legacy = await SecureStore.getItemAsync(key)
  if (legacy !== null) {
    journal.entries = encode(StoreValue.parse(legacy), journal)
    journal.legacy = true
  }
  await save(key, journal)
  if (journal.legacy) {
    await SecureStore.deleteItemAsync(key)
    delete journal.legacy
    await save(key, journal)
  }
  return journal
}

/** Provisions the journal while an unlocked app creates or migrates its primary session. */
export async function initialize(key: string) {
  await lock(key, async () => (await read(key)) ?? (await create(key)))
}

/** Reads the metadata and, only when the device permits it, the successor tokens. */
export async function getItem(key: string) {
  return lock(key, async () => {
    const journal = (await read(key)) ?? (await create(key))
    const secret = journal.entries.some((entry) => entry.envelope)
      ? await SecureStore.getItemAsync(key + '__secret').catch(() => null)
      : null
    if (secret !== null && !digestPattern.test(secret))
      throw new StoreValue.InvalidValueError()
    return JSON.stringify(
      journal.entries.map(({ envelope, ...entry }) => {
        if (!envelope || !secret) return entry
        if (
          !digestPattern.test(envelope.publicKey) ||
          !/^0x[0-9a-f]{48}$/.test(envelope.nonce) ||
          !/^0x(?:[0-9a-f]{2}){16,}$/.test(envelope.ciphertext)
        )
          throw new StoreValue.InvalidValueError()
        const plaintext = openBox(
          Bytes.fromHex(envelope.publicKey),
          Bytes.fromHex(secret as Hex.Hex),
          Bytes.fromHex(envelope.nonce),
          Bytes.fromHex(envelope.ciphertext),
        )
        if (!plaintext) throw new StoreValue.InvalidValueError()
        const to = Bytes.toString(plaintext)
        if (digest(to) !== entry.toDigest)
          throw new StoreValue.InvalidValueError()
        return { ...entry, to }
      }),
    )
  })
}

/** Stores the journal before a send, or records the sealed successor after its response. */
export async function setItem(key: string, text: string) {
  await lock(key, async () => {
    const journal = (await read(key)) ?? (await create(key))
    await save(key, {
      ...journal,
      entries: encode(StoreValue.parse(text), journal),
    })
  })
}

/** Removes both forms of the journal and its decryption key. */
export async function removeItem(key: string) {
  await lock(key, async () => {
    await SecureStore.deleteItemAsync(key)
    await SecureStore.deleteItemAsync(key + '__journal')
    await SecureStore.deleteItemAsync(key + '__secret')
  })
}
