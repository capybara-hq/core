---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An org's extension switch now starts or stops the extension only and no longer uninstalls its
plugin. Switching on an extension whose plugin is not installed in the org is 409
`extension.plugin_not_installed`; the Plugins page installs it. The org's Extensions and Models
pages list only the extensions of installed plugins (plus those without a plugin path), switching
one off asks for a plain confirmation, and the Models page links to the Plugins page when more model
services are offered.
