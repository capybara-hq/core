---
"@capybara-hq/device": patch
---

`capybara-device login` can sign in again into the connection of a device this computer logged
out of completely (same deployment and organization, nothing owed): the workspace stays; consent
starts fresh. A login
the computer refuses to store is given up at the deployment at once, so the device does not stay
signed in with a credential nobody holds.
