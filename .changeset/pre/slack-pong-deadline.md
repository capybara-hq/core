---
"@capybara-hq/kernel": patch
---

The Slack Socket Mode heartbeat measures its 5 s pong deadline from the oldest unanswered ping
instead of from the last pong. Before, a ping tick that the event loop ran later than the pong's
round trip closed a healthy connection with `1008 heartbeat expired` (a regression from #1971;
capybara-hq/plugins#546).
