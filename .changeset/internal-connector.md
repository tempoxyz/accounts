---
'accounts': minor
---

Added `Connector` to `accounts/internal`, with the state machines of a wagmi connector's `connect` and `disconnect` calls and the reads of the instance's session, store, and sign-in that `tempoId` uses. A wagmi connector loads it with `await import('accounts/internal')`. `tempoId` of `accounts/wagmi` now reads them through `Connector`. Deprecated `machines` of `accounts/wagmi` in favor of `Connector.machines`.
