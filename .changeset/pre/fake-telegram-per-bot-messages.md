---
"@capybara-hq/testing": patch
---

Record `botId` (the numeric prefix before `:`) on fake Telegram `messages` and `edits`, and add `FakeTelegramServer.message(chatId, messageId, botId?)` for bot-scoped message lookup.
