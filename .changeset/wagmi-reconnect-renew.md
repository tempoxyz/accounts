---
'accounts': patch
---

Fixed wagmi's `reconnect` with the `tempoId` connector on a page of a first-party app: a stored session whose access key expired now renews with one authorization, as the `react` plugin's first render does, in place of a sign-out that left wagmi disconnected.
