---
"@capybara-hq/device": minor
"@capybara-hq/testing": minor
---

Host services and signatures (device model simplification phase 2, spec §6.10).

- A running host service has signed statements verified by the machine: a `verify` frame on its
  event socket is answered with a `verified` frame. A `host-call` of that service is spent at its
  first verify; a delegation listing the service answers its scope for it; revocations refuse; the
  result echoes the statement digest. At most 20 verifies per second per service (more answer
  `malformed`); a malformed request is answered `malformed` and the socket stays open. Refusals
  are logged and reported for the kernel's audit.
- A host service start on a machine with enrolled keys needs a signature, checked before any
  consent dialog: a `host-service` call for exactly this service and files, the machine consent
  answering exactly this start, or a delegation listing the service. Without enrolled keys the
  phase 1 behaviour stays.
- `service.ensure` and `service.request` carry `approvals`; a request passes them to the service
  unread in its request envelope.
- `@capybara-hq/testing`: `fakeHostVerifySocket`, the machine's side of the event socket for plugin
  tests.
