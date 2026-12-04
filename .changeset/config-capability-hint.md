---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/plugin-tools": minor
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Add the `capability` config UI hint: a top-level deployment field names the extension point (or
points) whose capability reads it, so the extension page can draw one section per capability.
`validateConfigUi` takes `{ provides }` and refuses a point the extension does not provide, and
`fieldExtensionPoints` maps each top-level field to its points. A `plugin.json` `extension-deployment`
setup guide may name the `capability` it sets up. `capybara-plugin pack` and `check` refuse a hint
or guide naming a point the extension does not provide; the kernel drops such hints at load.
