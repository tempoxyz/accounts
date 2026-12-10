---
'accounts': minor
---

Added claimable accounts: `claim` on `Actions.device.authorize`, a `claim_pending` status from `Actions.device.poll`, `Actions.account.claim` to submit the owner key's signature, and `RequestError.claim` with the `claim_conflict`, `claim_expired`, `claim_pending`, `invalid_claim` and `invalid_signature` reasons.
