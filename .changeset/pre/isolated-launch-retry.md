---
"@capybara-hq/kernel": patch
---

An isolated lane whose launch the Engine guard refuses at its launch limit starts again (one retry per lane, 250 ms doubling to at most 2 s, ±50%, and never during the hold after a node limit refusal) while calls wait on it, within each call's deadline and cold start budget; a call that runs out gets a deadline or its cold start error, never the guard's refusal. Limits that free only when sandboxes end (`sandboxes`, `budget`) still fail at once. New counter `capybara.isolation.launch_retries` (with a `reason` for `gave_up`). The Engine guard counts an owner as live only once a launch of it is admitted.
