---
"@capybara-hq/kernel": patch
---

Allow isolated model endpoints to omit an optional secret key map. Private routes
still require exact consent, and credential references still require the selected
endpoint's own key.
