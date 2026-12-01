---
'accounts': minor
---

Made the `config` of `DurableObject.sessions` optional. Without it, each object uses the `url` and `scope` of the Worker's instance and no client authentication, so an app whose origin is its client ID writes `DurableObject.sessions()`.
