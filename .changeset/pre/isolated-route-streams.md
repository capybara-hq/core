---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Isolated extension routes serve large bodies, streams and WebSockets (plan task 3.2b, part 2;
reachable only through the isolation test seam until HTTP is marked isolatable). A request body
over 128 KiB is pulled by the sandboxed child in chunks, a large or streamed response is written
by it with credit (each chunk waits for the kernel's consumer), and a `websocket` route drives the
kernel's socket. Stream and socket invocations are leased past the 60 s unary call ceiling, up to
the route's longest life, and count in the lane's stream slots.
