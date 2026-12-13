---
'accounts': patch
---

Fixed sign-in to throw `Accounts.RequestError` with code `server_error` and status 200 for a non-string ID token.
