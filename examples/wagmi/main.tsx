/**
 * A wagmi app whose config comes from its Tempo ID instance: Connect signs in through the dialog and
 * requests an access key, the `wagmi/tempo` token hook then sends OUSD with that access key, and
 * Disconnect signs out.
 * Its client ID is its origin, so it needs no registration.
 * @module
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Accounts } from 'accounts'
import { wagmi } from 'accounts/wagmi'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { WagmiProvider } from 'wagmi'
import { App } from './App.js'

/**
 * The Tempo ID instance, on Tempo testnet. Each connection requests an access key that sends up to
 * 100 OUSD for a day, and `accounts.wagmi` is its wagmi config.
 */
const accounts = Accounts.create({
  accessKey: () => ({
    expiry: '1d',
    limits: [{ limit: '100', token: 'ousd' }],
  }),
  chain: 'testnet',
  plugins: [wagmi()],
})

const queryClient = new QueryClient()

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <WagmiProvider config={accounts.wagmi}>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </WagmiProvider>
  </React.StrictMode>,
)
