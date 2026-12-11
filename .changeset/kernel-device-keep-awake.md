---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

`PATCH /devices/:id` takes `keepAwake` (`off`, `while-busy`, `connected`) for a device with an owner: stored in `devices.keep_awake` (migration 0259), shown as `DeviceView.keepAwake` and sent to the connected machine as a `settings` request after each hello and on change. A device without an owner refuses it with `device.setting_not_allowed`.
