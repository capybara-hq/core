---
"@capybara-hq/testing": minor
---

Add the host device service fakes for kernel and plugin tests: `fakeHostServiceHandler` (a
`FakeDialInMachine` request handler that answers the service ops like `capybara-device`, host
services included), `setFakeHostConsent` (the machine owner's consent, bound to a files digest)
and `fakeHostServiceRunning`.
