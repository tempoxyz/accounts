---
'accounts': patch
---

Fixed the sign-ins with an access key to throw `Accounts.RequestError` with `server_error`, status 200, and `signedIn: true` for a response whose `account` is no address. Before, they threw status 0, as for a request without a response.
