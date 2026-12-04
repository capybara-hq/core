---
"@capybara-hq/capybara": patch
"@capybara-hq/web": patch
"@capybara-hq/kernel": patch
---

Give super admins the Extension tab on the platform Plugins surface: a plugin's detail holds the
extension's deployment status, permission review and deployment configuration, and extensions
without one plugin get their own page under Plugins. The Plugins list is a table with locked
builtin rows and a Deployment extensions section. The platform nav has four groups (Operations,
Access, Capabilities, Settings), `/admin/extensions` redirects permanently to `/admin/plugins`, and
Platform operation handoffs link to the new pages.
