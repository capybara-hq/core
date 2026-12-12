---
"@capybara-hq/device": minor
"@capybara-hq/testing": minor
---

Host services and signatures (device model simplification phase 2, spec §6.10).

- A running host service has signed statements verified by the machine: a `verify` frame on its
  event socket is answered with a `verified` frame. A `host-call` of that service is spent at its
  first verify; a delegation listing the service answers its scope for it; revocations refuse; the
  result echoes the statement digest. At most 20 verifies per second per service (more answer
  `rate_limited`, reported once a second; a connection over the rate five seconds in a row is
  closed); a malformed request is answered `malformed` and the socket stays open. Refusals are
  logged and reported for the kernel's audit.
- A host service start needs a signature, checked before any consent dialog and spent only when
  the start is admitted: a `host-service` call for exactly this service, files and arguments, the
  machine consent answering exactly this start (applied here; one start each), or a delegation
  listing the service. Without an enrolled key no host service starts. A revival relaunches only
  the last signed start under the same enrollment.
- `service.ensure` and `service.request` carry `approvals`; a request passes them to the service
  unread in its request envelope.
- `@capybara-hq/testing`: `fakeHostVerifySocket`, the machine's side of the event socket for plugin
  tests.
