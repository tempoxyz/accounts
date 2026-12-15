---
'accounts': patch
---

Fixed `session.fetch` to skip a token refresh when a 401 names JSON only in a media type parameter or subtype prefix.
