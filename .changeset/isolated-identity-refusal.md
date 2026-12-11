---
"@capybara-hq/kernel": patch
---

An isolated sign-in refused by policy answers `sso.account_not_allowed`, as in process, instead of
`sso.provider_error`: when the kernel's allowed-tenants check refuses the verified account, and when
the plugin throws `IdentitySourceRefused`, which crosses from the child only as the closed reply
`{ refused: "account_not_allowed" }` (no message text, no other value). Any other child error stays
`sso.provider_error`, and a refused account is never signed in.
