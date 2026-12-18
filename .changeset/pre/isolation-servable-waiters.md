---
"@capybara-hq/kernel": patch
---

Isolated extensions: a callback waiting only on its own principal's limits (its read limit or
borrow bound) no longer pauses other principals' borrowing; only waiters a released callback could
serve count (#1519).
