---
'accounts': patch
---

Fixed the `invalid_expiry` message for an `accessKey.expiry` duration that ends after the year 33658, such as `'99999999w'`: it named a Unix time and said to round it down with `Math.floor` or to pass Unix seconds, and now names the duration and says to use a shorter one.
