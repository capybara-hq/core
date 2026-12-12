---
"@capybara-hq/testing": patch
---

Reserve the shared port on IPv4 loopback first when fake servers listen on both loopback and a bridge address. This avoids choosing a port already used by a loopback-only server.
