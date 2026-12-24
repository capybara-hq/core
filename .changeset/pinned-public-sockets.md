---
"@capybara-hq/kernel": patch
---

Allow reviewed public-only WebSockets through HTTP and HTTPS proxies by tunneling to a
locally checked IP address while retaining the reviewed hostname for TLS verification.
Proxies with delegated name resolution remain unsupported for these sockets.
