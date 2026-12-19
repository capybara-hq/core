---
"@capybara-hq/kernel": patch
---

The isolated device wiring is installed at boot on every replica, with no test seam: the relay's
isolated capture, the gateway's isolated serving, the device call facade and the device providers'
isolated entry (#1519, 5.3a M1). Nothing is placed isolated yet: every released device provider
still carries its forcing key and runs in process until the 5.3a marking. Defense in depth kept
for that marking: the admission isolates a device provider only when every transport its keys
declare is marked, the isolated broker refuses the Docker and E2B engines, and an isolated device
refuses work that widens device access (outside-sandbox work, one-time approvals, and a create
wider than the device's current authority) before anything is sent.
