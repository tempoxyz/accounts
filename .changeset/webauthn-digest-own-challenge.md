---
"accounts": patch
---

Fixed `webAuthn` signing a requested digest (such as a key authorization's) when the ceremony answers a login with a challenge of its own: the digest is now signed by an assertion over the digest itself, instead of the login's assertion over the ceremony's challenge.
