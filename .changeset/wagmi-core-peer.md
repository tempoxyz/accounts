---
'accounts': patch
---

Removed `@wagmi/core` from peer dependencies, so `npm install accounts` no longer fails with `Cannot read properties of null (reading 'children')`. `@wagmi/core` lists `accounts@~0.18` as a peer, and npm fails on the cycle when the requested range admits that version.
