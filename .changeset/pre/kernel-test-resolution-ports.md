---
"@capybara-hq/kernel": patch
---

The isolation test seam's `net.hosts` (`KERNEL_ISOLATION_TEST_SEAMS`, tests only, never config,
environment or CLI) also maps one reviewed origin, `hostname:port`, to `{ address, port }`: the
connection goes to a fake on a random port while the URL, the Host header and TLS SNI keep the
reviewed hostname. Another port of that hostname is not redirected; https, redirects, body limits
and the link-local refusal are unchanged, and a kernel without the seam behaves as before. A seam
key's host part must be a DNS hostname (no IP literal, no bracketed IPv6 such as `[::1]:443`).
