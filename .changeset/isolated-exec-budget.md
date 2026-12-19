---
"@capybara-hq/kernel": patch
---

Let an isolated device-local exec run to its command's own timeout (test seam only): the exec's
relay capture covers the command's bound, the answer margin and room for the lane, up to the
isolated RPC's leased bound (24 h), instead of one unary request (60 s). Only an exec may outlast
a unary request, at capture and in the queued item.
