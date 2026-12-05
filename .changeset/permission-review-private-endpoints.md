---
"@capybara-hq/capybara": patch
---

The web permission reviews show each private endpoint alias (#1536): the permission confirm page,
the catalog import review and the update dialog show the origin the deployment configures for each
declared alias, or say it is not configured for the plugin and name the config key. An alias that
lists the plugin without its declaring it gets a warning: it is admitted in shadow mode only and
the enforcing release refuses it. The plugin's Extension tab counts such aliases in its pending
notice. The catalog import and update reviews carry `privateEndpoints` (deployment config, never
in the review hash).
