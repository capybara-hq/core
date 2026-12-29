---
"@capybara-hq/kernel": patch
---

Tell local conversation targets when the kernel has committed the first message's host service
review and its expiry job. Keep setup requests and device refusals separate.

Stop an unclaimed first message immediately, including while file approval is pending.
Late approval or redelivery cannot launch that message.
