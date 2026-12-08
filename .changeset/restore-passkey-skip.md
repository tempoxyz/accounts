---
'accounts': minor
---

Changed the instance's own restore, such as `session.get({ reauthorize: true })` and `useSession`'s mount, to pass `passkey: 'skip'`. A passkey-owned account now restores without an access key and without a prompt, and its passkey signs each later request. A renewal of an expired access key still ends the session.
