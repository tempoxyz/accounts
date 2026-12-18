---
'accounts': patch
---

Fixed a refreshed session to drop its organization when the refreshed ID token names none, as Tempo ID refreshes the grant of an organization that the sign-in did not name after the user leaves it.
