/**
 * Tests the refusals that cross Durable Object RPC as data, through `structuredClone`, which keeps
 * no error's class, as RPC does.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as BackendSessions from '../internal/BackendSessions.js'
import * as Permissions from '../Permissions.js'
import * as Rpc from './Rpc.js'

describe('Rpc', () => {
  test('carries RedirectUriRequiredError across RPC as its class', async () => {
    const result = await Rpc.wrap(() =>
      Promise.reject(new Accounts.RedirectUriRequiredError()),
    ).then(
      (wrapped) => structuredClone(wrapped),
      (error: unknown) => error,
    )

    const error = (() => {
      try {
        return Rpc.unwrap(result as Rpc.Result<never>)
      } catch (error) {
        return error
      }
    })()

    expect(error).toBeInstanceOf(Accounts.RedirectUriRequiredError)
  })

  test('carries a failed read of the storage across RPC as its class, without the error of the storage', async () => {
    const result = structuredClone(
      await Rpc.wrap(() =>
        Promise.reject(
          new BackendSessions.StoreReadError(new Error('storage detail')),
        ),
      ),
    )

    const error = (() => {
      try {
        return Rpc.unwrap(result as Rpc.Result<never>)
      } catch (error) {
        return error
      }
    })()

    expect(error).toBeInstanceOf(BackendSessions.StoreReadError)
    expect(result).toMatchInlineSnapshot(`
      {
        "error": {
          "name": "BackendSessions.StoreReadError",
        },
        "ok": false,
      }
    `)
  })

  test('carries an error of Permissions across RPC as its class, with `permissionsErrors`', async () => {
    const result = structuredClone(
      await Rpc.wrap(
        () =>
          Promise.reject(
            new Permissions.TokenUnknownError({
              chainId: 42431,
              token: 'nope',
            }),
          ),
        { permissionsErrors: true },
      ),
    )

    const error = (() => {
      try {
        return Rpc.unwrap(result as Rpc.Result<never>)
      } catch (error) {
        return error
      }
    })()

    expect(error).toBeInstanceOf(Permissions.TokenUnknownError)
    expect((error as Error).message).toMatchInlineSnapshot(
      `"Unknown token "nope" on chain 42431. Name a token that the chain lists, such as "ousd", or pass its address."`,
    )
  })

  test('rethrows an error of Permissions without `permissionsErrors`, for the `unwrap` of an earlier release', async () => {
    const error = await Rpc.wrap(() =>
      Promise.reject(new Permissions.InvalidLimitError({ limit: 'abc' })),
    ).then(
      (wrapped) => wrapped,
      (error: unknown) => error,
    )

    expect(error).toBeInstanceOf(Permissions.InvalidLimitError)
  })

  test('throws a refusal that the release does not list as an `Error`', () => {
    const error = (() => {
      try {
        return Rpc.unwrap({
          error: { message: 'Refused.', name: 'Permissions.OtherError' },
          ok: false,
        } as unknown as Rpc.Result<never>)
      } catch (error) {
        return error
      }
    })()

    expect(error).not.toBeInstanceOf(Accounts.PendingNotFoundError)
    expect((error as Error).message).toMatchInlineSnapshot(
      `"Unknown refusal "Permissions.OtherError" across RPC: the Durable Object runs another release than the Worker. Deploy one release to both."`,
    )
  })
})
