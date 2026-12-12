---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
---

Host service starts bind their arguments, and service verifications have a rate refusal.

- `hostServiceArgsDigest` and `hostServiceStartSubject`: a `host-service` statement's subject is
  the digest of the start's files and arguments. A `MachineConsentSubject` for a service (alone or
  with the host-services switch) carries `argsDigest`.
- `ServiceVerifyRefusal`: a service verification may be refused `rate_limited`; the
  `SignedAdmissionReason` `rate_limited` reports it.
- Kernel: the machine consent offered for a refused host start binds the start's arguments, and a
  retry checks them.
