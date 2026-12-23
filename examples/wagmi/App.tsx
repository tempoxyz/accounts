/** The controls of the wagmi example. @module */
import { useEffect } from 'react'
import { parseUnits, UserRejectedRequestError } from 'viem'
import { Addresses } from 'viem/tempo'
import { useConnect, useConnection, useConnectors, useDisconnect } from 'wagmi'
import { Hooks } from 'wagmi/tempo'

/** Shows the connected account and its transfer form, or the button that signs in. */
export function App() {
  const connection = useConnection()
  const [connector] = useConnectors()
  const connect = useConnect()
  // The sign-out also runs offline, so it fails with an error, not a silent pause.
  const disconnect = useDisconnect({ mutation: { networkMode: 'always' } })
  const send = Hooks.token.useTransferSync()
  const { reset } = disconnect

  // Another tab can connect another account with no disconnect, so a new address drops the last error.
  useEffect(() => reset(), [connection.address, reset])

  if (connection.status === 'reconnecting') return null
  if (connection.status !== 'connected')
    return (
      <main>
        <button
          disabled={connect.isPending}
          onClick={() => connect.mutate({ connector: connector! })}
          type="button"
        >
          Connect with Tempo
        </button>
        {/* A closed dialog or a denial is the user's choice, so the page shows no error. */}
        <p role="status">
          {connect.error instanceof UserRejectedRequestError
            ? undefined
            : connect.error?.message}
        </p>
      </main>
    )

  return (
    <main>
      <p>Tempo Account {connection.address}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          send.mutate({
            amount: parseUnits(String(form.get('amount')), 6),
            to: String(form.get('to')) as `0x${string}`,
            token: Addresses.ousd,
          })
        }}
      >
        <input aria-label="Recipient" name="to" placeholder="0x…" required />
        <input aria-label="Amount" name="amount" placeholder="1.00" required />
        <button disabled={send.isPending} type="submit">
          Send OUSD
        </button>
      </form>
      <p role="status">
        {send.data
          ? `Sent in ${send.data.receipt.transactionHash}.`
          : send.error?.message}
      </p>
      <button
        disabled={disconnect.isPending}
        onClick={() => disconnect.mutate()}
        type="button"
      >
        Disconnect
      </button>
      {/* A revocation without an answer, such as offline, keeps wagmi connected, so the user retries. */}
      <p role="status">{disconnect.error?.message}</p>
    </main>
  )
}
