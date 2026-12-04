/**
 * Seals a JSON value under a secret, as the `backend` plugin seals a redirect sign-in in progress into
 * its pending cookie. AES-256-GCM encrypts the value under a key that HKDF-SHA-256 derives from the
 * secret, and binds it to a context, such as the sign-in's session ID, so a sealed value opens only
 * under the context that sealed it. `accounts/internal` exports it, so an app that completes the
 * sign-in in its own callback seals its state the same way.
 * @module
 */
import { Base64 } from 'ox'

/** Unpadded URL-safe Base64, which a cookie value holds without encoding. */
const base64url = { pad: false, url: true } as const

/** The length of the initialization vector of AES-GCM, in bytes. */
const ivLength = 12

/** The fewest characters of a secret, so it holds at least 256 bits of a random string's entropy. */
export const minLength = 32

/**
 * Returns `data` sealed under `secret` and bound to `context`, as URL-safe Base64 of a random
 * initialization vector and the ciphertext.
 * @throws {TypeError} When `secret` holds fewer than {@link minLength} characters.
 *
 * @example
 * ```ts
 * import { Seal } from 'accounts/internal'
 *
 * const sealed = await Seal.seal({ state }, { context: state, secret })
 * ```
 */
export async function seal(data: unknown, options: seal.Options) {
  check(options.secret)
  const iv = crypto.getRandomValues(new Uint8Array(ivLength))
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { additionalData: encode(options.context), iv, name: 'AES-GCM' },
      await key(options.secret),
      encode(JSON.stringify(data)),
    ),
  )
  const bytes = new Uint8Array(ivLength + ciphertext.length)
  bytes.set(iv)
  bytes.set(ciphertext, ivLength)
  return Base64.fromBytes(bytes, base64url)
}

export declare namespace seal {
  type Options = {
    /** What the value is for, such as a session ID. Only the same context opens it. */
    context: string
    /** The secret, at least {@link minLength} characters. */
    secret: string
  }
}

/**
 * Returns the value that `sealed` holds, or `undefined` for a value that another secret or context
 * sealed, or that is malformed or changed.
 * @throws {TypeError} When `secret` holds fewer than {@link minLength} characters.
 *
 * @example
 * ```ts
 * import { Seal } from 'accounts/internal'
 *
 * const opened = await Seal.open(sealed, { context: state, secret })
 * ```
 */
export async function open(
  sealed: string,
  options: open.Options,
): Promise<unknown> {
  check(options.secret)
  try {
    const bytes = Uint8Array.from(Base64.toBytes(sealed))
    const plaintext = await crypto.subtle.decrypt(
      {
        additionalData: encode(options.context),
        iv: bytes.slice(0, ivLength),
        name: 'AES-GCM',
      },
      await key(options.secret),
      bytes.slice(ivLength),
    )
    return JSON.parse(new TextDecoder().decode(plaintext)) as unknown
  } catch {
    return undefined
  }
}

export declare namespace open {
  type Options = seal.Options
}

/**
 * Throws for a `secret` below {@link minLength} characters, such as an unset variable that reads
 * as `"undefined"`, so no value seals under a secret that a search finds offline.
 */
function check(secret: string) {
  if (secret.length < minLength)
    throw new TypeError(
      `Invalid \`secret\`: it holds ${secret.length} characters, below ${minLength}. Use at least ${minLength} random characters, such as from \`openssl rand -base64 32\`.`,
    )
}

/** Returns the UTF-8 bytes of `value`. */
function encode(value: string) {
  return new TextEncoder().encode(value)
}

/** Returns the AES-256-GCM key that HKDF-SHA-256 derives from `secret`. */
async function key(secret: string) {
  const material = await crypto.subtle.importKey(
    'raw',
    encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    {
      hash: 'SHA-256',
      info: encode('tempo-id:pending'),
      name: 'HKDF',
      salt: new Uint8Array(),
    },
    material,
    { length: 256, name: 'AES-GCM' },
    false,
    ['decrypt', 'encrypt'],
  )
}
