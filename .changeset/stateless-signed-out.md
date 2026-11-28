---
'accounts': patch
---

Changed the message of `Accounts.SignedOutError` from the `viem` plugin's default client and from `accounts.fetch` of an instance without a `store` outside a browser. Such an instance keeps no session of a sign-in, so the message names the `session` override or a `store`, in place of a sign-in.
