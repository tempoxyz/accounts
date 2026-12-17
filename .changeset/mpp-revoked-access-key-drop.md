---
'accounts': patch
---

Changed the `mpp` plugin to drop the private key of the instance session's access key once the chain refuses a charge of it as revoked, as `accessKey.revokeSync` does. A later `local.signIn` then authorizes a new access key, in place of the revoked one, whose charges the chain refuses.
