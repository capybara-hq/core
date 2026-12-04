---
"@capybara-hq/kernel": patch
---

The dial-in gateway drops a device's host service events (`service.event`) beyond its cap of
events waiting for the provider, logged once per connection, instead of closing the connection:
capybara-device keeps every unacknowledged event and sends it again, so nothing is lost.
