---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

New account invalidation stream `GET /api/v1/orgs/:orgId/me/stream` (SSE, any org member, a guest
included): it forwards content-free hints (`event: hint`, `data: {"kind"}` with kind `inbox`,
`requests`, `capabilities` or `platform-inbox`) addressed to the caller's account, its org role
and, for a super admin, the platform. Topics come only from the authenticated account, the
membership the kernel verified and the super admin flag. Every `runtime.sseRecheckMs` the stream
re-checks the credential, membership, role and account status: a lost membership, a disabled
account or a revoked session or token ends it with `event: error`, and a role change moves its
subscriptions. New config `runtime.meStreamMaxPerAccount` (default 8, hot,
`CAPYBARA_RUNTIME__ME_STREAM_MAX_PER_ACCOUNT`) caps an account's streams per replica; a new
stream over the cap closes the oldest with `event: closed` (`superseded`). Nothing publishes hints
yet; the kernel's writers and the web follow.
