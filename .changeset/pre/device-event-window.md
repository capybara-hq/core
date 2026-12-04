---
"@capybara-hq/device": patch
---

Send host service events with a bounded window (at most 16 unproven frames per connection, below
the kernel's cap of 32), oldest first, and resend failed stores on the live connection without
adding frames the gateway may still hold: a backlog of unacknowledged events no longer gets every
connection closed and keeps the device offline. A probe left unanswered for 60 s (a
deployment outage, a stalled provider) closes and reopens the connection so every unacknowledged
event goes again from the oldest, waiting longer after each such reconnect.
