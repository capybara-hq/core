---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Switching a device provider off (in an org, on the deployment, by uninstall or rollback, or when its
revision grant stops serving) owes, in the same transaction, the stop of every host service on its
devices, and every gateway replica closes the machines of those devices with 4004
(`DEVICE_CLOSE_PROVIDER_OFF`): the program must stop every host service on it and keep
reconnecting with backoff (not exit), so it can confirm the owed stops later (`capybara-device`
does not do this yet). A machine that connects while its provider is off is closed with 4004 instead of
answered 403; the connection's own checks (an event, the periodic credential check) close a machine
whose switch-off notice was lost. Once the provider is on again, the machine's next connect gets
the owed stops.
