---
'accounts': patch
---

Fixed `dialog.signIn` to reject negative spending limit durations with `Accounts.RequestError` and the reason `invalid_period`.
