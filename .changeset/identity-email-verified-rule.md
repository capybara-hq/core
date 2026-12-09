---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An identity policy can narrow `emailVerified` with `mapping.emailVerifiedRequireAny`: conditions on
a present claim (`claimPresent`) or the email's exact domain (`emailDomain`). The kernel reports a
verified email for an isolated identity source only when the provider's `emailVerified` claim is
`true` and one condition holds, so Google can keep `hd` or `gmail.com` as the authority. The rule
is part of the reviewed exchange key; a policy without it keeps its key and behavior.

The isolated identity broker now reads public list fields, and so an allowed-tenant list, of up to
64 entries (was 48), so a Google source configured with its maximum of 50 hosted domains signs in.
