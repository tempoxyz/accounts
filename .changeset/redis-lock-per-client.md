---
'accounts': patch
---

Fixed `Store.redis` to share its in-memory `lock` queue between the stores of one client, so a hold that waits for another store of the client sends one attempt in place of polling Redis each 10 milliseconds.
