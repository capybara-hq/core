---
"@capybara-hq/kernel": minor
---

Run host device services for platform plugins (local agents spec, Part 1): `ctx.deviceAccess`
`ensureHostService` / `hostRequest` / `stopHostService` / `personalDevices`, admitted only for a
declared host service of an enabled platform plugin, on the owner's own personal machine, under
the host gate (outside-sandbox work allowed and project reach `machine` under the platform and
org caps) and the machine owner's consent to the files digest; each new process is audited
`device.host_service.started`. Placement is state (`device_host_services`, migration 0216): the
stop is owed in the same transaction when the plugin is switched off or disabled, the gate
closes, the device is deleted, the person is removed from the org or their account is disabled,
and delivered by the `device-host-services-stop` maintenance job, again on the machine's next
connect and by a 5-minute sweep while it stays connected. Device service events
(`ctx.devices.serviceEvent`, `ctx.deviceAccess.onServiceEvent`, migration 0217 and the
`cap-device-service-events` queue) are stored once per device seq and delivered in order, at
least once, with a stall sweep. Host services are not counted for the conversation-deleted
notice.
