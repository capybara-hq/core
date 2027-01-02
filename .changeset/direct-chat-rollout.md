---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Keep direct chat off by default during mixed-version upgrades. Enable it with
`CAPYBARA_DIRECT_CHAT=true` after draining older replicas. Disabling it preserves history.
