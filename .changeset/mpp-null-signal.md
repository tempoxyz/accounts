---
'accounts': patch
---

Fixed `accounts.mpp().fetch` to ignore the input request's abort signal when the caller passes `signal: null`.
