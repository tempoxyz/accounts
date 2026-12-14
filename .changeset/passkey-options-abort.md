---
'accounts': patch
---

Fixed `passkey.signIn` to cancel the options request and reject with the signal's reason when the app aborts the sign-in.
