---
'accounts': patch
---

Fixed `accounts.authorize` for a third-party client ID, such as an origin, to reject with `rejected` before the authorization starts. `session.status` no longer moves from `signedOut` to `pending` and back, and the call loads no authorization code.
