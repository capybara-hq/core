---
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-sdk": patch
---

The kernel's log of an isolated sign-in refusal names who refused with a closed field
(`by: "allowed_tenants" | "plugin"`), never the plugin's message. `IdentitySourceRefused`'s
documentation states that in an isolated revision its message stays in the child and the kernel logs
no part of it.
