---
'accounts': minor
---

Added claimable accounts: `claim` on `Actions.device.authorize`, `device.authorize` and `device.signIn` takes a configurable account from Viem's `Account.fromConfig`, whose owner key becomes the grant's access key with `accessKey`'s permissions. `wait` checks the claim's transaction with the new `Claim.verify`, signs it with the owner key, and submits it. Added a `claim_pending` status from `Actions.device.poll`, `Actions.account.claim` to submit the owner key's signature, and `RequestError.claim` with the `claim_conflict`, `claim_expired`, `claim_pending`, `invalid_claim` and `invalid_signature` reasons.
