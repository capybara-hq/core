---
"@capybara-hq/plugin-sdk": minor
---

Declare host device services: `DeviceServiceSpec.host`, `permissions.deviceAccess.hostServices`, the `ctx.deviceAccess` host service methods, `DevicePersonScope`, `PersonalDeviceView`, the `hostServices` device feature, service event frames and `ctx.devices.serviceEvent`. A tool handler calls a host service method with `{ call, deviceId }` (`DeviceToolScope`); a page
action or query passes `{ person, deviceId }`, where `person` is the kernel-issued
`DevicePersonHandle` on `UiOrgActionArgs.person` / `UiOrgQueryArgs.person`. `PersonalDeviceView.hostServices`
and `outsideSandbox` are `null` while not known.
