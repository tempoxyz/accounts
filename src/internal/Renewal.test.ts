/**
 * Tests which expired access keys renew with no screen.
 * @module
 */
import { SignatureEnvelope } from 'ox/tempo'
import { describe, expect, test } from 'vite-plus/test'
import * as Renewal from './Renewal.js'

describe('headless', () => {
  const holder = '0x14791697260E4c9A71f18484C9f997B308e59325'
  const accessKey = { account: holder, chainId: 4217 } as const
  const passkey = { address: holder, owner: 'webAuthn' } as const

  test.each([
    [
      'an account of another owner than a passkey',
      { accessKey, account: { address: holder, owner: 'server' } },
      true,
    ],
    ['a session without an account', { accessKey }, true],
    ['an account of passkeys alone', { accessKey, account: passkey }, false],
    [
      'an account of passkeys alone in lowercase',
      {
        accessKey,
        account: {
          ...passkey,
          address: holder.toLowerCase() as typeof holder,
        },
      },
      false,
    ],
    [
      'an account of passkeys alone, for an access key of another account',
      {
        accessKey,
        account: {
          ...passkey,
          address: '0x0000000000000000000000000000000000000001',
        },
      },
      true,
    ],
    [
      'an account of passkeys alone, for an access key on another chain than the session, as during a switch',
      { accessKey: { ...accessKey, chainId: 42431 }, account: passkey },
      true,
    ],
    [
      'an account of passkeys alone, for an access key beside a session without one',
      { account: passkey },
      true,
    ],
  ] as const)('%s returns %o', (_, session, requests) => {
    expect(
      Renewal.headless({ accessKey, session }) === requests,
    ).toMatchInlineSnapshot(`true`)
  })

  const secp256k1 = {
    signature: { r: 1n, s: 1n, yParity: 0 },
    type: 'secp256k1',
  } as const
  const webAuthn = {
    metadata: {
      // The relying party's hash, the flags, and the counter.
      authenticatorData: `0x${'00'.repeat(32)}0500000000`,
      clientDataJSON: '{"type":"webauthn.get"}',
    },
    publicKey: { prefix: 4, x: 1n, y: 1n },
    signature: { r: 1n, s: 1n },
    type: 'webAuthn',
  } as const
  /** The fields of a configurable account's signature with two owners. */
  const configurable = {
    account: holder,
    config: {
      owners: [
        { owner: '0x0000000000000000000000000000000000000001', weight: 1 },
        { owner: '0x0000000000000000000000000000000000000002', weight: 1 },
      ],
      salt: `0x${'00'.repeat(32)}`,
      threshold: 2,
      version: 0n,
    },
    type: 'configurable',
  } as const

  test.each([
    ['a passkey', webAuthn, false],
    [
      'two passkeys',
      { ...configurable, signatures: [webAuthn, webAuthn] },
      false,
    ],
    ['another owner', secp256k1, true],
    [
      'one of two owners with a passkey',
      {
        ...configurable,
        config: { ...configurable.config, threshold: 1 },
        signatures: [webAuthn],
      },
      true,
    ],
    [
      'a passkey and another owner',
      { ...configurable, signatures: [secp256k1, webAuthn] },
      true,
    ],
  ] as const)(
    'an access key that %s signed, for a session without an account',
    (_, signature, requests) => {
      const signed = {
        ...accessKey,
        keyAuthorization: { signature: SignatureEnvelope.toRpc(signature) },
      }

      expect(
        Renewal.headless({ accessKey: signed, session: { accessKey } }) ===
          requests,
      ).toMatchInlineSnapshot(`true`)
    },
  )

  test('requests the renewal of an access key that a passkey signed for an account of another owner', () => {
    const signed = {
      ...accessKey,
      keyAuthorization: { signature: SignatureEnvelope.toRpc(webAuthn) },
    }

    expect(
      Renewal.headless({
        accessKey: signed,
        session: { accessKey, account: { address: holder, owner: 'server' } },
      }),
    ).toMatchInlineSnapshot(`true`)
  })
})

describe('refused', () => {
  const account = '0x14791697260E4c9A71f18484C9f997B308e59325'
  const accessKey = { account, chainId: 4217 } as const
  const renewal = {
    accessKey,
    handoff: false,
    passkey: 'skip',
    session: { accessKey, account: { address: account, owner: 'webAuthn' } },
    thirdParty: false,
  } as const

  test.each([
    ['a passkey account without a prompt', renewal, true],
    ['a call that runs the prompt', { ...renewal, passkey: true }, false],
    [
      'a call that names no `passkey`',
      { ...renewal, passkey: undefined },
      false,
    ],
    [
      'a page with the state of a handoff',
      { ...renewal, handoff: true },
      false,
    ],
    ['a third-party app', { ...renewal, thirdParty: true }, false],
    [
      'an account of another owner',
      {
        ...renewal,
        session: { accessKey, account: { address: account, owner: 'server' } },
      },
      false,
    ],
  ] as const)('%s', (_, options, refuses) => {
    expect(Renewal.refused(options) === refuses).toMatchInlineSnapshot(`true`)
  })
})
