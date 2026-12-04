---
"@capybara-hq/capybara": patch
"@capybara-hq/web": patch
---

Give org admins one Plugins surface: a plugin table with locked builtin and failed setup rows,
deployment extensions, and plugin detail tabs where the Extension tab holds the extension switch and
organization configuration. Members no longer get plugin management routes, and `/extensions`
redirects permanently to `/plugins`.
