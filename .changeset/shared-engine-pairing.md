---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Allow paired device-docker on the opt-in shared Engine when both guards verify runsc. The enrollment CLI identifies shared runsc separately from distinct Engines. Existing Engine identities and the dedicated userns default are preserved.
