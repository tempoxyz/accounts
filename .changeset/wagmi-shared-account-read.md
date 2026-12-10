---
'accounts': patch
---

Improved `tempoId` of `accounts/wagmi` to send one Tempo Account read when several instances on one store, such as the tabs that a browser restores at once, read the account of the same access token, and added `session.stored` to `Plugin.Context`.
