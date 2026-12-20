---
"@capybara-hq/testing": patch
---

Packed model suites leave a reviewed Ark management pair (`permissions.arkDiscovery`) unset instead
of refusing it as an unbrokered secret, and pass a live pair through at its nested path. Every
data-plane secret still needs a reviewed bearer placement.
