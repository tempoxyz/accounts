---
'accounts': patch
---

Fixed `redirect` with `open` to remove its sign-out flag only in one atomic step: with the store's `update`, or in one IndexedDB transaction for the default store in a browser. On any other store the flag stays, so each later sign-in sends `prompt=login`. Before, a sign-in on IndexedDB or a store without `update` read the flag and then removed it, which could drop a flag that another tab's sign-out wrote in between.
