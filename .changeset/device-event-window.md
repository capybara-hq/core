---
"@capybara-hq/device": patch
---

Send host service events with a bounded window (at most 16 unproven frames per connection, below
the kernel's cap of 32), oldest first, and resend failed stores on the live connection without
adding frames the gateway may still hold: a backlog of unacknowledged events no longer gets every
connection closed and keeps the device offline.
