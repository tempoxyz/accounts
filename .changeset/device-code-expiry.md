---
'accounts': patch
---

Fixed `device.signIn` and `device.request` to reject with `expired_token` if the code expires while `onCode` is pending.
