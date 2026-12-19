---
"@capybara-hq/kernel": patch
---

Isolated device providers (test seam only): service calls (ensure, status, stop, request, host
stop, tree stop and service network sync) run through the broker step, stops on the reserved
control path, and the dial-in relay carries the service bodies to the authenticated socket.
openStream relays only the open step: the host then holds the stream over its own tickets,
closes it on caller abort, revocation, lease loss or connection replacement, and caps held
streams per lane and org.
