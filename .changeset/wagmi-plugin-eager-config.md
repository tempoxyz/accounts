---
'accounts': patch
---

Fixed `accounts.wagmi` to create its default config with the instance, so wagmi's storage hydrates before `WagmiProvider` mounts, and a page that reloads shows the stored connection as `reconnecting` from its first render, not as `connecting` without an address.
