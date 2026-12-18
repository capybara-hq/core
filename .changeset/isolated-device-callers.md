---
"@capybara-hq/kernel": patch
---

Bind isolated device-local provider calls to their kernel callers (test seam only): each lease point
hands its lease and authority to the provider explicitly, the conversation-deleted notice, the owed
loopback refresh and the service network renewal act as the device owner read from the kernel's
rows for their one method (dropped when the owner is removed or disabled), a service request or
start that cannot fit its budget is refused before any frame, and the relay checks a service
admission's owner and a service spec's file and env keys.
