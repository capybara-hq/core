---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
---

Extensions declare the `net.privateEndpoints` aliases they may use:
`permissions.net.privateEndpoints: [{ alias, purpose: { zh, en } }]` (at most 10 aliases, each
matching the new `PRIVATE_ENDPOINT_ALIAS_RE`, the same rule as the config alias; the purpose is
required). Each alias is one sensitive, isolatable, blocking permission key
`permissions.net.privateendpoints:<alias>` (new catalog family; `PERMISSION_CATALOG_VERSION` is 3,
so every review hash and the Compose bootstrap preseed change). The permission review route and
`capybara extensions review` show, beside each declared alias, the origin this deployment's alias of
that name points at for the plugin (deployment config, not part of the review hash). Shadow mode:
aliases still admit the plugins they list; the enforcing cutover (plan task 1.5a) admits only a
plugin whose revision grant holds the alias key. The manifest fixes the alias name: configure
exactly `object-store`, `llm-gateway`, `e2b` or `telegram-api` (docs/deploy/upgrade.md).
