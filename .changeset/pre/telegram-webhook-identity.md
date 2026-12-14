---
"@capybara-hq/kernel": patch
---

Allow one bodyless Telegram getMe request after the host authenticates a webhook, so a cold bot identity cache can be populated without exposing the bot token.
