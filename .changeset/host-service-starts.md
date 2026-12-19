---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

`PersonalDeviceView.hostServiceStarts` lists the latest start outcome of each of the calling
extension's declared host services on the person's device: `waiting` (the machine was asked and
may be asking its owner), `denied` (the owner refused that start on the machine) or `running`,
each with the time it was recorded. The kernel records it under the device lock in the
transaction of each step; the next start replaces it, and a confirmed stop or the device's
deletion removes it. Only `personalDevices` shows it: to the person, on their own devices.
