---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/device": patch
"@capybara-hq/capybara": patch
---

Use lowercase private hosts across signing and device admission, including bracketed IPv6 addresses.
Verify deferred approvals in counter order when the same signature also authorizes the command.
Recheck fresh passkey counters under the machine lock before storing an approval.
