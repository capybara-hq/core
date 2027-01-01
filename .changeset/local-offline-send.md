---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Wait up to ten minutes for an offline computer when sending a follow-up in a local
conversation. Let the owner cancel individual waiting messages from any signed-in device.
Retry a follow-up with exponential backoff only when a closed device receipt confirms
it was not executed. Refresh delivery results when the event stream is disconnected.

During a rolling update, older workers still follow their original delivery and retry policy.
The offline deadline applies once all workers have upgraded. Refresh older browser tabs to see
waiting messages and their results.
