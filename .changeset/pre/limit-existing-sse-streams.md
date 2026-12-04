---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Cap each account's org UI, platform UI and conversation SSE streams independently per replica.
The oldest stream receives a superseded close when a new stream exceeds its family's runtime
limit. Web clients wait for the page to return to view before reopening a superseded stream.
