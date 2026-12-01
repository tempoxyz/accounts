---
'accounts': patch
---

Fixed `accounts.account.get`, and the account read of the `tempoId` connector's `connect`, to throw `Accounts.RequestError` with `server_error` and status 0 for a read without a response, in place of the platform's `TypeError`.
