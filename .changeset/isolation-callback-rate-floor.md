---
"@capybara-hq/kernel": patch
---

Isolated extensions: brokered callback rate control starts only once a 250 ms window dispatched
at least 16 callbacks, and never sets a lower rate. Before, a short event-loop spike from other
work with only a few member callbacks running cut the rate to a few per window, so a member's
sequential callbacks each waited a whole window (222 ms measured with no heavy load, #1519).
