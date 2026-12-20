---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Isolated model providers can place their key on a reviewed request under the `ark-v1` and
`bailian-v1` region profiles. The kernel derives the origin from the same effective config as
the key. Review lists every possible origin. Each operation limits the method, path, query and
DashScope headers. Bailian model lookup is bound to the current stream's model.

Public Anthropic model retrieval now checks the same exact path and model as the private gateway.
The isolated model broker rejects child-supplied Authorization, Cookie and X-Api-Key headers
even on keyless requests. Image downloads without credentials use public-only network checks.
