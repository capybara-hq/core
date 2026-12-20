---
"@capybara-hq/testing": patch
---

Packed model suites leave a reviewed Ark management pair (`permissions.arkDiscovery`) unset instead
of refusing it as an unbrokered secret, and pass a live pair through at its nested path. Every
data-plane secret still needs a reviewed bearer placement. A live run on a host whose only egress
is an HTTP(S) proxy sets `CAPYBARA_TEST_NET_HTTPS_PROXY` (and optionally `CAPYBARA_TEST_NET_NO_PROXY`),
and both tiers then reach the vendor through that same `net.httpsProxy`.
