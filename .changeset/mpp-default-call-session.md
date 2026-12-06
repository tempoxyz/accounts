---
'accounts': patch
---

Fixed a `fetch` or MCP tool call of the default `mpp` plugin to send nothing when the instance's session ends, or holds another user, while `accounts/mpp` loads for the first time. It rejects with `Accounts.SignedOutError`, as a session manager does.
