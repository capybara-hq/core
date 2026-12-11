---
"@capybara-hq/kernel": patch
---

The isolated extension broker builds its option schemas once instead of on every `kv.set`, `kv.incr`, `queue.add`, secret write and storage upload callback.
