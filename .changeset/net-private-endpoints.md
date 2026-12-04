---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
---

`net.privateEndpoints`: named private destinations a super admin grants to plugins. An extension's
`ctx.net.fetch` made outside an organization may reach an alias's exact origin, under its path
prefix and with its methods, when the alias names the plugin. The host is still resolved, checked
and pinned. Link-local and metadata addresses stay closed, loopback needs `allowLoopback`, and the
isolation Engine API is never reachable. Alias requests bypass `net.httpsProxy`, and redirects are
not followed. Organization requests keep their own allowances. A refused platform request names the
alias variables to add. `capybara bootstrap` and a starting kernel warn (and, once object-store-s3's
pin is its `ctx.net` build, refuse before installing) when object-store-s3's private endpoint has no
alias. The admin health overview shows the same gap. The compose file ships the `object-store` alias
for the bundled SeaweedFS.
