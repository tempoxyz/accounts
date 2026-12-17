/**
 * The entry of the Tempo ID controller: `TempoId.create`, a connection over a Tempo ID instance with
 * no framework, and the errors of its `connect`. The entry imports nothing from `@wagmi/core`.
 * wagmi's `tempoId` connector, from `@wagmi/core/tempo`, adapts it to wagmi.
 *
 * @example
 * ```ts
 * import { TempoId } from 'accounts/tempo-id'
 * import { http } from 'viem'
 * import { tempo } from 'viem/tempo/chains'
 *
 * const tempoId = TempoId.create({
 *   chains: [tempo],
 *   transports: { [tempo.id]: http() },
 * })
 *
 * const { accounts } = await tempoId.connect()
 * ```
 * @module
 */
export {
  AccountUnavailableError,
  ChainNotConfiguredError,
  SignInIncompleteError,
  SignInRequiredError,
  StoreRequiredError,
} from './Connector.js'
export * as TempoId from './TempoId.js'
