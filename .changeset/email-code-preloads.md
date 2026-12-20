---
'accounts': patch
---

Changed `email.sendCode` to return after the code request, without waiting for the store reads or the module that `email.signIn` needs.
