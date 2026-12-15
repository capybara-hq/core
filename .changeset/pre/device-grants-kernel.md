---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Keep owner device grants and conversation directories active until withdrawn. Require device protocol 10 and drain outstanding stops before new dispatch. Drain timed grants before upgrading the kernel.

**Do not deploy these images.** They still pin the protocol 9 provider `device-local` 0.1.0-rc.31. This release carries the protocol 10 SDK. Deploy only the following release that pins the matching protocol 10 providers.
