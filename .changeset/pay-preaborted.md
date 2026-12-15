---
'accounts': patch
---

Fixed `accounts.pay` to reject with the signal's reason if it already aborted, even for a payment above the access key's limit.
