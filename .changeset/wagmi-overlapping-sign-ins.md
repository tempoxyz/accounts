---
'accounts': patch
---

Fixed the `connect` of the `tempoId` connector of `accounts/wagmi` to return the account of the instance's held session, so a tab whose sign-in overlaps another tab's sign-in on the shared store connects the session that the store keeps, not the account of the session that it replaced.
