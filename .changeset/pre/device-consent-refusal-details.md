---
"@capybara-hq/plugin-sdk": minor
---

`DeviceAccessError` takes `details` (`DeviceConsentRefusalDetails`: the machine's
`DeviceConsentRefusalReason` and, on a machine without a display, the queued prompt id) for a
`host_consent_missing` refusal. A device provider passes the machine's reason through; the kernel
reads only these fields, never the provider's message, and writes its own text.
