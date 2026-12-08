---
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/plugin-tools": patch
"@capybara-hq/capybara": patch
---

Add reviewed, invocation-scoped placement of configuration credentials for isolated directory and
web search providers, including credential exchange. The kernel retains credentials and derived
tokens and revokes their use through the grant epoch.
