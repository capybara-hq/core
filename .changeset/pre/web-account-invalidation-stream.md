---
"@capybara-hq/capybara": patch
"@capybara-hq/web": patch
---

The web app refreshes the inbox, requests and capability pickers from the account invalidation
stream (one stream per browser per org, shared between tabs through Web Locks and a
BroadcastChannel), and pauses the 30 s inbox polls while it is connected.
