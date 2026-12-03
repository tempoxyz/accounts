---
'accounts': minor
---

Added `secret` to the `backend` plugin, which seals each redirect sign-in without an access key into its pending cookie, so the start writes nothing to the store. Added `returnTo` to `handler.authenticate`, so a login page sends a user with a Tempo ID session straight to the next page. Added `prompt: 'none'` to `redirect.signIn`, which signs in only a browser with a Tempo ID session and shows no page. `backend.start` now returns the `prompt` that the request carries, and silent mode renders a page signed out when a store of an earlier release drops it.
