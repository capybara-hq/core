---
"@capybara-hq/device": patch
---

Stop up to four independent host trees at once during withdrawal so a slow tree does not block the other stop receipts.

Prevent queued service revivals and new streams during shutdown. Keep the connection open for final host event acknowledgements during local shutdown and retry kept events before logout.

Identify missing local stop receipts immediately, explain cancellation limits and reconcile exact receipts on retry.
