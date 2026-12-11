---
"@capybara-hq/plugin-sdk": minor
---

`MachineConsent` carries `epoch` (1 to 64 characters of `A-Z a-z 0-9 _ -`, random for each newly
created consent file; `MACHINE_CONSENT_EPOCH_RE`), and `parseMachineConsent` refuses a revision
above `MACHINE_CONSENT_MAX_REVISION` (2^31 − 1). `DeviceConsentRefusalReason` adds `rate_limited`
(the machine shows no more dialogs for now); `declined` means only that the owner refused a moment
ago.
