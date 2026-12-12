---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-tools": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Catalog 14 lets isolated revisions register policy hooks and tightens in-process checks too.
In both modes only a successful `undefined` return allows the action. Return exactly
`{ deny: string }` to deny with a reason. Verdicts must fit in 16 KiB. Missing, malformed, late or
revoked decisions deny the action. Existing policy-only server grants move to isolation
without another approval. The kernel retires those forcing reasons after all live replicas
upgrade and preserves unrelated server permissions.
