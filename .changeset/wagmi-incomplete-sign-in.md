---
'accounts': patch
---

Fixed the `tempoId` connector to throw `SignInIncompleteError` when a token refresh replaces the held tokens but the sign-in sets no session.
