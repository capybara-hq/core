---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Let people cancel follow-ups while a previous turn is stopping. Start a fresh ten-minute
wait on each confirmed disconnect and clear the timer on reconnect.
Wake them after repeated stops and restore offline waiting after a confirmed refusal.
Reject stale device enrollments on the first attempt and report unsent follow-ups if startup fails.

Hide brief stop waits and remove Cancel as soon as the waiting message is claimed.
Recover early or lost connectivity checks and poll less often after stop retries run out.
Settle withdrawn messages before older workers can claim them during a rolling upgrade.

Apply migration 0328 before upgrading workers and API replicas. Older workers can still
expire online waits using the legacy timestamp. Run erasure with upgraded workers.
Refresh older clients to see Cancel.
