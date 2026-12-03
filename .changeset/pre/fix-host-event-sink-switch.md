---
"@capybara-hq/device": patch
---

Guard `HostServiceEvents.send` against synchronous sink switches so a replaced connection cannot
mark an event sent in the new connection's resend epoch map, and remove the unused public
`resend()` method.
