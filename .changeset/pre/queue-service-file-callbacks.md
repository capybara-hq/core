---
"@capybara-hq/kernel": patch
---

Queue isolated service file uploads under the host's shared request quota, including when several lanes upload at once. Cancellation releases the wait without sending the request.
