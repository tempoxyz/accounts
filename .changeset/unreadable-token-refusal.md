---
'accounts': patch
---

Fixed `session.fetch` to return a 401 response instead of throwing when the app had read or locked its JSON body and no challenge requested a refresh.
