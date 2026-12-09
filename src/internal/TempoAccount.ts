/**
 * One of a user's Tempo Accounts, as a Viem configurable account (TIP-1107) with Tempo ID's fields.
 * @module
 */
import { Account } from 'viem/tempo'

/**
 * A version 0 configuration that does not derive the account's address: Viem's
 * `Account.AddressMismatchError`, whose `derived` is the address that the configuration derives.
 */
export const AddressMismatchError = Account.AddressMismatchError
export type AddressMismatchError = Account.AddressMismatchError

/**
 * One of the user's Tempo Accounts: the Viem configurable account (TIP-1107) that
 * `Account.fromConfig` from `viem/tempo` returns, with the account's keys, its signer of key
 * authorizations, and its realm. A client signs and sends with it as it is. On a chain with
 * configurable accounts, a passkey among `keys` that is one of the user's signs as an owner. The
 * account holds functions, so it does not serialize. Store the value of {@link serialize}, and
 * rebuild the account with {@link deserialize}. The instance's store keeps it as JSON, and
 * `accounts.session.get` rebuilds it with no request.
 *
 * The Viem account holds `address`, `config`, and `owners`, each on the chain of the request:
 *
 * - `address`: the account's address. On a chain whose accounts are
 *   [configurable](https://github.com/tempoxyz/id/blob/main/docs/configurable-accounts.md#addresses-by-chain),
 *   an account that Tempo ID created has the address that its configuration derives. On any other
 *   chain, or without a chain, it has its owner key's address.
 * - `config`: the account's configuration, as Viem holds it: its owners and their weights, salt,
 *   threshold, and version. `undefined` without a chain, or on a chain whose accounts are not
 *   configurable, where the account holds its address alone.
 * - `owners`: the owners that sign for the account on the page: each passkey among `keys` with a
 *   `credential`, as `Account.fromWebAuthnP256` builds it. Empty off a configurable chain.
 */
export type TempoAccount = Account.ConfigurableAccount & {
  /**
   * The owner keys, each with who holds it. A
   * [configurable account](https://github.com/tempoxyz/id/blob/main/docs/configurable-accounts.md)
   * can have several, such as two passkeys.
   */
  keys: readonly TempoAccount.Key[]
  /**
   * Who signs the account's key authorizations: a passkey (`webAuthn`), which signs only on a
   * Tempo ID page, or a wallet that a first-party app linked (`linked`), which signs only in that
   * app. Treat another value as an owner that may refuse a key authorization, such as with
   * `webauthn_required`.
   */
  owner: 'linked' | 'webAuthn' | (string & {})
  /**
   * The account's [realm](https://github.com/tempoxyz/id/blob/main/docs/realms.md). An app reaches
   * only the accounts of its realms.
   */
  realm: {
    /** `default`, or a realm that an app's settings name, such as `tempo-cash`. */
    id: string
    /** The display name, such as `Tempo Cash`. */
    name: string
  }
}

export declare namespace TempoAccount {
  /** One owner key of a Tempo Account. */
  type Key = {
    /** The owner key's address. */
    address: `0x${string}`
    /**
     * The app that linked the wallet, for a `linked` key. Only that app signs for the wallet and
     * unlinks it.
     */
    app?: { clientId: string } | undefined
    /**
     * The passkey that holds the key, for a `webAuthn` key that is one of the user's passkeys. On a
     * chain with configurable accounts, the account signs with it as an owner.
     */
    credential?: Key.Credential | undefined
    /** Who holds the key, as for `TempoAccount.owner`. */
    type: 'linked' | 'webAuthn' | (string & {})
  }

  namespace Key {
    /** A passkey that holds an owner key. */
    type Credential = {
      /** The credential ID, base64url. */
      id: string
      /** The uncompressed P256 public key, hex. Its address is the key's. */
      publicKey: `0x${string}`
      /** The passkey's relying party ID, such as `tempo.xyz`. */
      rpId: string
    }
  }
}

/**
 * Rebuilds a Tempo Account from the value of {@link serialize}, with no request, through Viem's
 * `Account.deserialize`. On a chain with configurable accounts, a passkey among `keys` whose
 * `credential` derives one of the configuration's owners signs as that owner, through `getFn`.
 * Throws {@link AddressMismatchError} for a version 0 configuration that does not derive `address`.
 * A later version keeps `address`, since its configuration no longer derives it.
 *
 * @example
 * ```ts
 * const account = TempoAccount.deserialize(JSON.parse(localStorage.getItem('account')!))
 * ```
 */
export function deserialize(
  value: Serialized,
  options: deserialize.Options = {},
): TempoAccount {
  const { address, config, keys, owner, realm } = value
  const credentials = keys.flatMap((key) =>
    key.credential ? [key.credential] : [],
  )
  const account = Account.deserialize(
    { address, ...(config ? { config } : {}) },
    { credentials, getFn: options.getFn },
  )
  return { ...account, keys, owner, realm }
}

export declare namespace deserialize {
  type Options = {
    /** Runs the ceremony of a passkey owner in place of `navigator.credentials.get`. */
    getFn?: Account.fromWebAuthnP256.Options['getFn'] | undefined
  }
}

/**
 * Instantiates a {@link TempoAccount}.
 *
 * @example
 * ```ts
 * const tempoAccount = TempoAccount.from({
 *   ...Account.fromConfig({ owners: ['0x…'] }),
 *   keys: [{ address: '0x…', type: 'webAuthn' }],
 *   owner: 'webAuthn',
 *   realm: { id: 'default', name: 'Tempo' },
 * })
 * ```
 */
export function from(value: TempoAccount): TempoAccount {
  return value
}

/**
 * A Tempo Account as JSON, which {@link serialize} returns and {@link deserialize} rebuilds: Viem's
 * `Account.Serialized`, with Tempo ID's fields.
 */
export type Serialized = Account.Serialized & {
  /** The owner keys, as for `TempoAccount.keys`. */
  keys: readonly TempoAccount.Key[]
  /** Who signs the account's key authorizations, as for `TempoAccount.owner`. */
  owner: TempoAccount['owner']
  /** The account's realm, as for `TempoAccount.realm`. */
  realm: TempoAccount['realm']
}

/**
 * Returns the JSON form of `account`, which {@link deserialize} rebuilds. It holds public values
 * only: addresses, the configuration, and the public keys of passkeys.
 *
 * @example
 * ```ts
 * localStorage.setItem('account', JSON.stringify(TempoAccount.serialize(account)))
 * ```
 */
export function serialize(account: TempoAccount): Serialized {
  const { keys, owner, realm } = account
  return { ...Account.serialize(account), keys, owner, realm }
}

/**
 * Returns the address of `account` that the app `clientId` reuses without a read, or `undefined` if
 * another app linked the wallet that owns it. Only the linking app unlinks a wallet, and another
 * app's session never learns of the unlink, so that app reads the account again.
 *
 * @example
 * ```ts
 * const address = TempoAccount.reusable(session.account, { clientId: 'tempo-cash' })
 * ```
 */
export function reusable(
  account: TempoAccount | undefined,
  options: reusable.Options,
): `0x${string}` | undefined {
  if (!account) return undefined
  const elsewhere = account.keys.some(
    (key) => key.type === 'linked' && key.app?.clientId !== options.clientId,
  )
  return elsewhere ? undefined : account.address
}

export declare namespace reusable {
  type Options = {
    /** The client ID of the app that reads the account. */
    clientId: string
  }
}
