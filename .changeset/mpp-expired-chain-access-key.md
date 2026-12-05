---
'accounts': patch
---

Fixed `accounts.fetch` and the payers of `accounts.mpp` to throw `Accounts.AccessKeyRequiredError` for the instance's session whose access key on the chain expired while another of its access keys holds, as `accounts.pay` does. A session whose every access key expired still throws `Accounts.SignedOutError`.
