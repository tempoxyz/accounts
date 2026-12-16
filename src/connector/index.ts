/**
 * The entry of the Tempo ID connector: `tempoId`, a [wagmi](https://wagmi.sh) connector whose wallet
 * is a Tempo ID instance. The entry imports nothing from `@wagmi/core`: the connector reads the
 * config that wagmi passes to it, as `tempoId.Config` names it. wagmi re-exports it from
 * `@wagmi/core/tempo`, `wagmi/tempo`, `@wagmi/connectors`, and `wagmi/connectors`.
 *
 * @example
 * ```ts
 * import { createConfig, http } from '@wagmi/core'
 * import { tempoId } from 'accounts/connector'
 * import { tempo } from 'viem/tempo/chains'
 *
 * const config = createConfig({
 *   chains: [tempo],
 *   connectors: [tempoId()],
 *   transports: { [tempo.id]: http() },
 * })
 * ```
 * @module
 */
export {
  AccountUnavailableError,
  ChainNotConfiguredError,
  SignInIncompleteError,
  SignInRequiredError,
  StoreRequiredError,
  tempoId,
} from './Connector.js'
