---
"@capybara-hq/device": patch
---

Stop up to four independent host trees at once during withdrawal so a slow tree does not block the other stop receipts.

Prevent queued service revivals and new streams during shutdown. Keep the connection open for final host event acknowledgements during local shutdown and retry kept events before logout.

Allow managed recovery on shutdown timeout and wait for launchd shutdown during service stop and restart.

Report pending events even when another service lacks stop proof, identify missing receipts, explain cancellation limits and reconcile exact receipts on retry.
