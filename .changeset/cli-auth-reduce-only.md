---
"accounts": patch
---

`CliAuth` now refuses to complete a device code with a key authorization broader than the pending request. Its expiry must be at or before the requested expiry, and each spending limit must match a requested token and period at or below its requested amount, with no limits added or dropped. Approvers can still narrow a request. Completion fails with `Key authorization grants more than the device code request.` and the code stays pending.
