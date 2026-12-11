---
"@capybara-hq/capybara": patch
---

Update the official marketplace and bootstrap pins to the brokered-only push providers (push-apns,
push-fcm and push-jpush deliver through the kernel's push broker and no longer read their
credentials) and device-docker / device-e2b 0.1.0-rc.40. Regenerate the Compose bootstrap review
preseeds for both isolation profiles.
