---
'accounts': patch
---

Fixed `mpp`'s `fetch` to keep inherited and non-enumerable `headers` of its `init`, so a charge honors their `Accept-Payment` header.
