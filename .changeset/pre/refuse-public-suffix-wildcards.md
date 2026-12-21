---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Reject public suffix wildcards such as `*.github.io` in new public host allowlists and operation rules. Existing platform and organization settings remain readable. Replace these entries with narrower domains before saving the list again.

Before upgrading, remove public suffix wildcards from `devices.network.hosts` in configuration files or Nacos and from `CAPYBARA_DEVICES__NETWORK__HOSTS`. The kernel refuses to start with these entries in startup configuration.
