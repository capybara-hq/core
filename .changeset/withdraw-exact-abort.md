---
"@capybara-hq/kernel": patch
---

Withdrawing a revoked registration now aborts only its own in-flight work: the tool, hook and
provider calls entered under the revoked key (through the instance's in-flight tracker, ending with
`RegistrationWithdrawnError`) and the requests and response streams of a revoked route, while the
extension's other in-flight work keeps running. The model sees `PLUGIN_WITHDRAWN_TOOL_ERROR` for an
aborted tool call. Takes effect once revocation is enforced (plan task 1.5a).
