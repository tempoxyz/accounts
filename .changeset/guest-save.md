---
'accounts': minor
---

Added `Actions.guest.upgrade`, which signs only the account's upgrade (TIP-1113) with the guest key pair. A guest payment's page posts `tempo-id:guest.save` with the upgrade that saves the guest account to the user's new passkey, and `accounts.pay` replies with the signed upgrade. Once the chain includes it, the page posts `tempo-id:guest.saved`, and the instance forgets the guest key pair.
