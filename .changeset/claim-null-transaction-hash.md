---
'accounts': patch
---

Fixed `Actions.account.claim` to return `transactionHash: undefined` when Tempo ID recovers a claim whose transaction the chain does not hold, such as a sponsored one, and answers `transaction_hash: null`. A device grant's `expired_token` after such a claim no longer names a transaction.
