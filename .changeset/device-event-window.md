---
"@capybara-hq/device": patch
---

Send host service events with a bounded window (16 in flight per connection, below the kernel's
cap of 32), oldest first: a backlog of unacknowledged events no longer gets every connection closed
and keeps the device offline.
