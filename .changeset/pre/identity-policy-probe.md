---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

Add `ctx.net.probeIdentityPolicy()` for an isolated identity source's setup checks. The kernel
checks the reviewed identity policy with the client credentials it holds, under the sign-in
exchange's review key (no new review key): it posts a fixed invalid code with a fixed `.invalid`
redirect URI to the policy's `tokenUrl`, so no token can be issued, and for an OpenID Connect policy
compares `<first issuer>/.well-known/openid-configuration` with the policy's issuers, `authorizeUrl`,
`tokenUrl` and `jwksUrl`. It takes no argument, is rate limited per revision (`rate_limited`), and
answers only statuses, closed codes and the names of mismatched fields, never a body, header,
token or message.
