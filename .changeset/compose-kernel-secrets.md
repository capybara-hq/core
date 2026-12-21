---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Pass the Compose master key, setup token and kernel device-engine caller secret through private files to keep their values out of container inspection. Compose requires a nonempty CAPYBARA_SETUP_TOKEN.
