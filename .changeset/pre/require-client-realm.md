---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/plugin-tools": patch
"@capybara-hq/kernel": patch
---

A browser client entry now requires `client.realm` (`inPage` or `isolated`). `validateClientSection`
(and so `parsePluginManifest` and the kernel's import) refuses a section with an entry and no realm,
`capybara-plugin pack` and `check` refuse it as `client-realm` instead of warning, and the kernel no
longer defaults a missing realm to `inPage`. Every official plugin with a browser client declares
its realm in the pinned releases. Republish a third-party plugin with a browser client after adding
`"client": { "realm": "inPage" }` to its source `plugin.json`.
