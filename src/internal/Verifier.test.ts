/**
 * Tests of the ownership of a pending redirect.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as Plugin from '../Plugin.js'
import * as Store from '../Store.js'
import * as Verifier from './Verifier.js'

/** Returns the configuration of an instance on `chain`, after a switch to `selected`. */
async function config(options: {
  chain: number
  resource?: Accounts.Config['resource']
  selected?: number | undefined
}) {
  let captured: Plugin.Context['config'] | undefined
  const accounts = Accounts.create({
    chain: options.chain,
    clientId: 'tempo-example-web',
    plugins: [
      Plugin.from({
        actions: (context) => {
          captured = context.config
          return {}
        },
        id: 'capture',
      }),
    ],
    ...(options.resource !== undefined ? { resource: options.resource } : {}),
    store: Store.memory(),
    url: 'https://id.example',
  })
  if (options.selected !== undefined)
    await accounts.switchChain({ chainId: options.selected })
  return captured!
}

describe('Verifier.owns', () => {
  test('refuses the redirect of another Tempo ID deployment with the same app and chain, and a redirect of an earlier version, which names no issuer', () => {
    const auth = Accounts.from({
      chain: 42431,
      clientId: 'tempo-example-web',
      issuer: 'https://public.example',
      url: 'https://id.example',
    })
    const pending = { chainId: 42431, clientId: 'tempo-example-web' }

    expect({
      earlier: Verifier.owns(auth, pending),
      legacy: Verifier.owns(auth, {}),
      other: Verifier.owns(auth, {
        ...pending,
        issuer: 'https://id.other.example',
      }),
      own: Verifier.owns(auth, {
        ...pending,
        issuer: 'https://id.example',
      }),
    }).toMatchInlineSnapshot(`
      {
        "earlier": false,
        "legacy": false,
        "other": false,
        "own": true,
      }
    `)
  })

  test('owns a redirect of its configured chain after a switch of the selected chain, and refuses one of another configured chain on the selected chain', async () => {
    const switched = await config({ chain: 4217, selected: 42431 })
    const other = await config({ chain: 42431 })
    const redirect = {
      chainId: 4217,
      clientId: 'tempo-example-web',
      configured: 4217,
      issuer: 'https://id.example',
    }

    expect({
      earlier: Verifier.owns(switched, { ...redirect, configured: undefined }),
      other: Verifier.owns(other, { ...redirect, chainId: 42431 }),
      switched: Verifier.owns(switched, redirect),
    }).toMatchInlineSnapshot(`
      {
        "earlier": false,
        "other": false,
        "switched": true,
      }
    `)
  })

  test('owns a redirect of its configured resources, also in another order, and refuses one of another resource or without one', async () => {
    const none = await config({ chain: 42431 })
    const a = await config({
      chain: 42431,
      resource: 'https://mcp-a.example/mcp',
    })
    const ab = await config({
      chain: 42431,
      resource: ['https://mcp-a.example/mcp', 'https://mcp-b.example/mcp'],
    })
    const ba = await config({
      chain: 42431,
      resource: ['https://mcp-b.example/mcp', 'https://mcp-a.example/mcp'],
    })
    const base = {
      chainId: 42431,
      clientId: 'tempo-example-web',
      configured: 42431,
      issuer: 'https://id.example',
    }
    const forA = { ...base, resources: Verifier.resourcesOf(a) }
    const forAB = { ...base, resources: Verifier.resourcesOf(ab) }

    expect({
      aOwnsForA: Verifier.owns(a, forA),
      aOwnsForNone: Verifier.owns(a, base),
      baOwnsForAB: Verifier.owns(ba, forAB),
      noneOwnsForA: Verifier.owns(none, forA),
      noneOwnsForNone: Verifier.owns(none, base),
    }).toMatchInlineSnapshot(`
      {
        "aOwnsForA": true,
        "aOwnsForNone": false,
        "baOwnsForAB": true,
        "noneOwnsForA": false,
        "noneOwnsForNone": true,
      }
    `)
  })
})
