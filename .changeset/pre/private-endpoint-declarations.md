---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
---

Extensions declare the `net.privateEndpoints` aliases they may use:
`permissions.net.privateEndpoints: [{ alias, purpose: { zh, en } }]` (at most 10 aliases; the
purpose is required). Each alias matches the new `PRIVATE_ENDPOINT_ALIAS_RE`: lower-case words of
letters and digits joined by single hyphens, at most 63 characters. The kernel config's alias rule
is now the same, so an alias such as `a-` or `a--b`, which has no environment form, is refused
there too. Each alias is one sensitive, isolatable, blocking permission key
`permissions.net.privateendpoints:<alias>` (new catalog family; `PERMISSION_CATALOG_VERSION` is 3,
so every review hash and the Compose bootstrap preseed change), shown as sensitive in the legacy
approval views too (its own "privateEndpoints" group, reason `private_endpoint`).

The permission review route and `capybara extensions review` show, beside the review, each
declared alias with the origin this deployment's alias of that name grants the plugin, and every
alias that lists the plugin without its declaring it (admitted in shadow mode only). That
deployment config is not part of the review hash. The admin overview's private endpoint list
reports such undeclared aliases too (kind `undeclared`, never blocking yet).

Shadow mode: aliases still admit the plugins they list; the enforcing cutover (plan task 1.5a)
admits only a plugin whose revision grant holds the alias key. The manifest fixes the alias name:
configure exactly `object-store`, `llm-gateway`, `e2b`, `telegram-api` or `web-gateway`
(docs/deploy/upgrade.md).

Upgrade notes: a kernel without this release refuses a plugin version that declares an alias, so
upgrade the kernel before such plugins. Upgrading a plugin that is not a bootstrap plugin to the
version that declares an alias needs a new approval even when the deployment configures no alias:
the new key holds the upgrade until a super admin approves it.
