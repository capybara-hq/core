---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An in-process push provider with a brokered implementation and reviewed push endpoints delivers
through the kernel's push broker, as an isolated one does: the plugin builds the template and
classifies the response, and the device token and credential stay with the kernel.
