---
"@capybara-hq/kernel": patch
---

Isolated channel gateways: a grant fence that is not a revocation and lands while a term reads the
org admission policy now backs off and reopens the connection like any other such fence, instead
of ending it as `cancelled` (#2195).
