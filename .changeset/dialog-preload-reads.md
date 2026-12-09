---
'accounts': patch
---

Fixed `dialog`'s frame preload at a page load that restores the session to wait for the page's `session.get` calls, so a restore that starts after a first `session.get` loads no frame. Added `reads` to the session of `Plugin.Context`.
