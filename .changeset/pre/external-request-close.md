---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A `conversation-target@1` target can close an `external_request` it no longer needs an answer to
with the new `external_request_closed` event (`cancelled`, `expired` or `superseded`): the kernel
resolves the request's inbox item, refuses later answers with 409 `conversation.request_closed`,
and the web shows the request as closed. The kernel also recognises a provider's
`DeviceAccessError("capability_missing")` from another SDK copy by name and code.
