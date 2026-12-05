---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Members can connect channels to agents they own: they see every channel connection of the org
(others' without config or secrets), change and remove only their own, and never set the unbound
policy or webhook inbound. The org switch `channelsMemberConnect` (on by default; an API token or
the Platform tool may only turn it off) stops new member connections.
