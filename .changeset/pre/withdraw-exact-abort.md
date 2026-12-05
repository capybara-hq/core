---
"@capybara-hq/kernel": patch
---

Withdrawing a revoked registration now aborts only its own in-flight work: the tool, hook and
provider calls entered under the revoked key (through the instance's in-flight tracker, ending with
`RegistrationWithdrawnError`; channel webhooks and file previewers included) and the requests of a
revoked route, whose connection is closed and whose late result becomes 503
`extension.unavailable`. The extension's other in-flight work keeps running. Replacing or removing
an instance keeps its behaviour: route requests see `req.signal` abort and a handler that still
returns has its response sent. A request whose route stops being served while its body uploads
answers 503 without reaching the handler. The model sees `PLUGIN_WITHDRAWN_TOOL_ERROR` for an
aborted tool call. Takes effect once revocation is enforced (plan task 1.5a).
