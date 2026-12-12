---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Isolated codec result sinks share one 256 MiB budget per replica (core#1862 review L1). Past it,
`codec.write` answers `overloaded` (logged once per sink with the plugin and org) and an isolated
web fetch fails as `unavailable`, so concurrent fetches, or a provider filling every sink on
purpose, cannot hold more memory than the budget.
