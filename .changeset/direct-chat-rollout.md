---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Keep direct chat off by default during mixed-version upgrades. Enable it with
`CAPYBARA_DIRECT_CHAT=true` after draining older replicas. Disabling it preserves history and lets
the current turn finish its sub-agent work. Queued messages wait for the owner to resume sending.
