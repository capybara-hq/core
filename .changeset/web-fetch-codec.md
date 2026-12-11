---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
"@capybara-hq/capybara": patch
---

The `web-fetch@1` codec for isolated providers (plan task 3.2e). The point stays unmarked until
3.3a; tests reach it through the isolation test seam's new `webFetchFixture` flag.

- A codec method may declare `lease: true`: its call takes a stream slot and runs past the 60 s
  unary ceiling under an RPC lease the kernel renews: the lane start budget first, then the method
  limit from the ready lane, always capped by the caller's deadline. A unary method above 60 s is
  refused at registration.
- A codec invocation may carry a bounded result sink (`codec.write`, chunks of at most 64 KiB, an
  absolute cap of 8 MiB). `web-fetch.fetch` sends the page's markdown through it, at most
  `min(web.fetch.maxPageChars, 2,097,152)` characters; the kernel checks it is valid UTF-8 of the
  length the reply states.
- One `web-fetch.fetch` may make at most 10 `net.fetch` requests, redirect hops included. The
  eleventh is refused and logged with the plugin, org and hop count (never the URL), and the call
  fails with an actionable tool error.
- `@capybara-hq/testing`: the `isolation-web-fetch` fixture, and the `webFetchFixture` admission
  flag.
