---
"@capybara-hq/kernel": patch
---

Isolated device streams (test seam only): the per-lane stream slot is reserved before the open
step, so an open over the cap never reaches the machine; a stream the machine closes is released
at once (its last delivered messages stay readable); openStream is refused when the caller's
deadline is more than 60 s away; a failed idle recheck closes the stream as revoked.
