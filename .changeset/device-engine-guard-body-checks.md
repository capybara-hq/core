---
"@capybara-hq/kernel": patch
---

The device-engine guard decides the container create body itself: only the profile's keys and
values are admitted, `SecurityOpt` is exactly `no-new-privileges`, the runtime follows the mode,
and creates and pulls must name a pinned image in both modes.
