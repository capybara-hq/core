---
"@capybara-hq/kernel": patch
---

Check local DNS answers before proxy CONNECT and route granted private hosts directly. Platforms with a proxy that enforces private-address denial can explicitly delegate DNS checks with net.proxyResolvesNames.
