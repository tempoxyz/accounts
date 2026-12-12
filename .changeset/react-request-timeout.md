---
'accounts': patch
---

Fixed `accounts.useSession` to retry the default session check on a later mount after an HTTP 408 timeout.
