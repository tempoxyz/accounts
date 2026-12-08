---
'accounts': patch
---

Added `Accounts.SignInLoopError`, which `redirect.login()` throws at a page's fourth call within a minute in one tab, instead of redirecting again. A page that returns from Tempo ID without an account and calls `redirect.login()` again now stops after three redirects.
