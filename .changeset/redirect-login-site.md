---
'accounts': minor
---

Added the sign-in of a page on Tempo ID's site domain, such as `tempo.com`: `redirect.login` sends a signed-out visitor straight to the site's sign-in page there too, and `Actions.redirect.createUrl` takes the page request's `cookie`, whose handoff states an app with client credentials pushes, so the authorization takes the session that Tempo ID kept pending.
