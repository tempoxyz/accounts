---
'accounts': patch
---

Changed the Expo examples of `expo` and `secureStore` to import `Accounts` from `accounts/lite`. Metro puts each dynamic import in the one bundle of the app, so the default plugins of `accounts` add about 400 kB of minified code.
