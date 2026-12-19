---
"@capybara-hq/kernel": patch
---

An isolated service event handler's call now ends with its delivery attempt, when the attempt
times out or the host service permission is withdrawn. A handler can no longer keep writing after
its attempt failed.
