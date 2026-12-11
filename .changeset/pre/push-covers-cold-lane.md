---
"@capybara-hq/kernel": patch
---

A device registration waits up to 10 s (was 2 s) for the push provider's `apps()`, so an isolated
provider whose deployment lane is still starting (after a deploy or an idle reap) no longer refuses
the registration with `push.provider_unavailable`. The public meta's coverage listing keeps its 2 s
budget per provider.
