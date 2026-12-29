/**
 * Tests the chain IDs that the package names as constants against Viem's chain definitions.
 * @module
 */
import {
  tempo,
  tempoDevnet,
  tempoLocalnet,
  tempoTestnet,
} from 'viem/tempo/chains'
import { describe, expect, test } from 'vite-plus/test'
import * as Chains from './Chains.js'

describe('Chains', () => {
  test.each([
    ['devnet', Chains.devIds.devnet, tempoDevnet.id],
    ['localnet', Chains.devIds.localnet, tempoLocalnet.id],
    ['mainnet', Chains.ids.mainnet, tempo.id],
    ['testnet', Chains.ids.testnet, tempoTestnet.id],
  ] as const)('names the ID of %s as Viem does', (_, id, expected) => {
    expect(id).toBe(expected)
  })

  test.each([
    ['mainnet', true],
    ['testnet', true],
    [4217, true],
    ['42431', true],
    [1337, false],
    [31318, false],
    ['local', false],
  ] as const)(
    'builtIn returns whether %s is mainnet or testnet',
    (chain, expected) => {
      expect(Chains.builtIn(chain)).toBe(expected)
    },
  )
})
