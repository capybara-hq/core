---
"@capybara-hq/kernel": patch
---

Under the isolation test seam's device access entry only, a host service no longer forces the
server in process: the server stays isolated and the host key forces the device realm, which the
isolated admission takes from the live grant (never a harness flag). A device-only grant keeps
host services for that seamed server until its device realm is revoked. Production placement and
grants are unchanged.
