---
'accounts': patch
---

Fixed `device.signIn` in an instance that holds no session, such as a second CLI process on the same `Store.file`: another instance's sign-out now runs its `afterSignOut` hooks, so the sign-in rejects with `SupersededError` at once and sends no further poll. Before, it polled until the user approved the code, redeemed the code, and then revoked the new tokens.
