---
"accounts": patch
---

The relay's auto-swap now covers a shortfall only for a fill that is a single TIP-20 `transfer` or `transferWithMemo`, when the reported token, amount and balance match that transfer and the sender's balance on the chain. Other fills that revert with `InsufficientBalance` return the error instead of a swap.
